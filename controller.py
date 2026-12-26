"""Raspberry Pi -> PCA9685 control; imports GPIO/I2C only in hardware mode."""

import json
import math
import os
import threading
import time
from pathlib import Path

DEFAULT_CONFIG = Path(__file__).with_name("config.json")
COMMANDS = {"arm", "follow", "hold", "center", "estop", "reset", "disarm"}


def number(value, name):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"{name} must be a finite number")
    return value


def load_config(path=DEFAULT_CONFIG):
    config = json.loads(Path(path).read_text(encoding="utf-8"))
    for key in ("i2c_bus", "i2c_address", "oe_gpio", "estop_gpio"):
        if type(config[key]) is not int:
            raise ValueError(f"{key} must be an integer")
    if config["i2c_bus"] < 0 or not 0x08 <= config["i2c_address"] <= 0x77:
        raise ValueError("invalid I2C bus/address (use a 7-bit address)")
    if any(not 0 <= config[key] <= 27 for key in ("oe_gpio", "estop_gpio")):
        raise ValueError("GPIO numbers must use BCM numbering, between 0 and 27")
    if config["oe_gpio"] == config["estop_gpio"] or {config["oe_gpio"], config["estop_gpio"]} & {2, 3}:
        raise ValueError("OE and estop must use distinct GPIOs, excluding I2C GPIO2/3")
    for key in ("pwm_hz", "tick_hz", "watchdog_s"):
        if number(config[key], key) <= 0:
            raise ValueError(f"{key} must be positive")
    if not 40 <= config["pwm_hz"] <= 60 or not 10 <= config["tick_hz"] <= 100:
        raise ValueError("use 40..60 Hz servo PWM and 10..100 Hz controller ticks")
    if not 0.1 <= config["watchdog_s"] <= 2:
        raise ValueError("watchdog_s must be between 0.1 and 2 seconds")
    joints = config["joints"]
    if len(joints) != 12:
        raise ValueError("exactly 12 joint configurations are required")
    channels = []
    for joint in joints:
        channel = joint["channel"]
        if type(channel) is not int or not 0 <= channel <= 15 or channel in channels:
            raise ValueError("PCA9685 channels must be unique integers from 0 to 15")
        channels.append(channel)
        if type(joint["enabled"]) is not bool or type(joint["invert"]) is not bool:
            raise ValueError("enabled and invert must be booleans")
        for key in ("min_deg", "center_deg", "max_deg", "min_us", "max_us", "speed_dps"):
            number(joint[key], key)
        if not 0 <= joint["min_deg"] <= joint["center_deg"] <= joint["max_deg"] <= 180:
            raise ValueError("joint limits must contain the center and stay within 0..180 degrees")
        if not 400 <= joint["min_us"] < joint["max_us"] <= 2600:
            raise ValueError("invalid servo pulse range")
        if not 0 < joint["speed_dps"] <= 200:
            raise ValueError("joint speed must be between 0 and 200 degrees/second")
    return config


class PCA9685:
    def __init__(self, bus, address=0x40, frequency=50):
        self.bus, self.address = bus, address
        prescale = round(25_000_000 / (4096 * frequency)) - 1
        self.frequency = 25_000_000 / (4096 * (prescale + 1))
        self.bus.write_byte_data(address, 0x00, 0x30)  # sleep, auto-increment
        self.bus.write_byte_data(address, 0x01, 0x04)  # totem-pole output
        self.bus.write_byte_data(address, 0xFE, prescale)
        self.all_off()
        self.bus.write_byte_data(address, 0x00, 0x20)
        time.sleep(0.005)
        self.bus.write_byte_data(address, 0x00, 0xA0)  # restart

    def set_pulse(self, channel, pulse_us):
        count = max(1, min(4095, round(pulse_us * self.frequency * 4096 / 1_000_000)))
        self.bus.write_i2c_block_data(self.address, 0x06 + channel * 4,
                                    [0, 0, count & 0xFF, (count >> 8) & 0x0F])

    def all_off(self):
        self.bus.write_i2c_block_data(self.address, 0xFA, [0, 0, 0, 0x10])


class PiHardware:
    def __init__(self, config):
        os.environ.setdefault("GPIOZERO_PIN_FACTORY", "lgpio")
        from gpiozero import Button, OutputDevice
        from smbus2 import SMBus

        self.oe = self.estop = self.bus = self.driver = None
        try:
            # active-low OE; start high, with all PWM outputs inhibited.
            self.oe = OutputDevice(config["oe_gpio"], active_high=False, initial_value=False)
            # NC auxiliary contact: closed to GND is safe; open/broken wire stops.
            self.estop = Button(config["estop_gpio"], pull_up=True, bounce_time=None)
            self.bus = SMBus(config["i2c_bus"])
            self.driver = PCA9685(self.bus, config["i2c_address"], config["pwm_hz"])
        except BaseException:
            self.close()
            raise

    def stop_pressed(self):
        return not self.estop.is_pressed

    def inhibit(self, disabled):
        self.oe.off() if disabled else self.oe.on()

    def set_pulse(self, channel, pulse_us):
        self.driver.set_pulse(channel, pulse_us)

    def all_off(self):
        self.driver.all_off()

    def close(self):
        # Assert OE before any I2C operation, including when I2C has failed.
        try:
            if self.oe is not None:
                self.oe.off()
        finally:
            try:
                if self.driver is not None:
                    self.driver.all_off()
            finally:
                for resource in (self.bus, self.estop, self.oe):
                    if resource is not None:
                        try:
                            resource.close()
                        except Exception:
                            pass


class DryRunHardware:
    """Same controller behavior with no GPIO, I2C, or physical output."""

    def __init__(self):
        self.disabled = True
        self.pulses = {}
        self.stopped = False

    def stop_pressed(self):
        return self.stopped

    def inhibit(self, disabled):
        self.disabled = disabled

    def set_pulse(self, channel, pulse_us):
        self.pulses[channel] = pulse_us

    def all_off(self):
        self.pulses.clear()

    def close(self):
        self.inhibit(True)
        self.all_off()


class ArmController:
    def __init__(self, config, hardware, clock=time.monotonic):
        self.config, self.hardware, self.clock = config, hardware, clock
        self.joints = config["joints"]
        self.current = [joint["center_deg"] for joint in self.joints]
        self.target = self.current.copy()
        self.state, self.armed, self.estopped, self.fault = "disarmed", False, False, None
        self.last_command = self.last_tick = clock()
        self.lock = threading.RLock()
        self.stop_event = threading.Event()
        self.thread = None
        self.closed = False
        self.hardware.inhibit(True)

    def _off(self):
        self.armed = False
        self.target = self.current.copy()
        try:
            self.hardware.inhibit(True)
        finally:
            self.hardware.all_off()

    def _trip(self, reason=None):
        self.estopped, self.state = True, "estop"
        if reason is not None:
            self.fault = str(reason)
        self._off()

    def command(self, command, angles=None):
        if command not in COMMANDS:
            raise ValueError("unknown command")
        if command == "follow":
            if not isinstance(angles, list) or len(angles) != 12:
                raise ValueError("follow requires 12 angles")
            angles = [number(value, "angle") for value in angles]
        with self.lock:
            if self.closed:
                raise RuntimeError("controller is closed")
            try:
                if command == "estop":
                    self._trip()
                    return
                if command == "disarm":
                    self._off()
                    self.state = "estop" if self.estopped else "disarmed"
                    return
                if self.hardware.stop_pressed():
                    self._trip()
                    raise ValueError("release hardware estop / close NC contact first")
                if self.fault:
                    raise ValueError("hardware fault: restart after inspecting wiring")
                if command == "reset":
                    self._off()
                    self.estopped, self.state = False, "disarmed"
                    return
                if self.estopped:
                    raise ValueError("estop is latched; reset before arming")
                if command == "arm":
                    if not self.armed:
                        self.current = [joint["center_deg"] for joint in self.joints]
                        self.target = self.current.copy()
                        self._write_outputs()
                        self.hardware.inhibit(False)
                        self.armed = True
                    self.state = "hold"
                    self.target = self.current.copy()
                elif not self.armed:
                    raise ValueError("outputs are disabled; arm first")
                elif command == "follow":
                    self.target = [max(j["min_deg"], min(j["max_deg"], value))
                                   for j, value in zip(self.joints, angles)]
                    self.state = "follow"
                elif command == "center":
                    self.target = [joint["center_deg"] for joint in self.joints]
                    self.state = "center"
                elif command == "hold":
                    self.target = self.current.copy()
                    self.state = "hold"
                self.last_command = self.clock()
            except (OSError, RuntimeError) as exc:
                try:
                    self._trip(exc)
                finally:
                    raise

    def _write_outputs(self):
        for joint, logical_angle in zip(self.joints, self.current):
            if joint["enabled"]:
                # Invert around the calibrated center, then apply physical limits.
                angle = 2 * joint["center_deg"] - logical_angle if joint["invert"] else logical_angle
                angle = max(joint["min_deg"], min(joint["max_deg"], angle))
                pulse = joint["min_us"] + angle / 180 * (joint["max_us"] - joint["min_us"])
                self.hardware.set_pulse(joint["channel"], pulse)

    def tick(self):
        with self.lock:
            now = self.clock()
            dt = max(0, min(now - self.last_tick, 0.05))
            self.last_tick = now
            try:
                if self.hardware.stop_pressed():
                    if not self.estopped:
                        self._trip()
                    return
                if not self.armed or self.estopped:
                    return
                if self.state == "follow" and now - self.last_command >= self.config["watchdog_s"]:
                    # Freeze at the commanded output, not the previous distant target.
                    self.target = self.current.copy()
                    self.state = "hold"
                changed = False
                for index, joint in enumerate(self.joints):
                    delta = self.target[index] - self.current[index]
                    step = joint["speed_dps"] * dt
                    if delta:
                        self.current[index] += max(-step, min(step, delta))
                        changed = True
                if changed:
                    self._write_outputs()
            except Exception as exc:
                self.fault = str(exc)
                self.estopped, self.armed, self.state = True, False, "estop"
                try:
                    self._off()
                except Exception:
                    pass  # OE is attempted before the failing I2C all-off write.

    def snapshot(self):
        with self.lock:
            return {
                "state": self.state, "armed": self.armed, "estopped": self.estopped,
                "fault": self.fault, "angles": self.current.copy(),
                "targets": self.target.copy(), "joints": self.joints,
                "enabled_channels": [j["channel"] for j in self.joints if j["enabled"]],
                "dry_run": isinstance(self.hardware, DryRunHardware),
            }

    def start(self):
        def run():
            period = 1 / self.config["tick_hz"]
            while not self.stop_event.wait(period):
                self.tick()
        self.thread = threading.Thread(target=run, name="arm-controller", daemon=True)
        self.thread.start()

    def close(self):
        if self.closed:
            return
        self.stop_event.set()
        if self.thread:
            self.thread.join(timeout=2)
        with self.lock:
            if self.closed:
                return
            self.closed = True
            self.armed = False
            self.state = "estop" if self.estopped else "disarmed"
            self.hardware.close()


def create_controller(config_path=DEFAULT_CONFIG, dry_run=False):
    config = load_config(config_path)
    hardware = DryRunHardware() if dry_run else PiHardware(config)
    try:
        controller = ArmController(config, hardware)
        controller.start()
        return controller
    except BaseException:
        hardware.close()
        raise
