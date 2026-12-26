import copy
import json
import tempfile
import unittest
from pathlib import Path

from controller import ArmController, DryRunHardware, PCA9685, load_config


class Clock:
    def __init__(self):
        self.now = 100.0

    def __call__(self):
        return self.now


class FailingHardware(DryRunHardware):
    fail = False

    def set_pulse(self, channel, pulse_us):
        if self.fail:
            raise OSError("I2C bus disconnected")
        super().set_pulse(channel, pulse_us)

    def all_off(self):
        if self.fail:
            raise OSError("I2C bus disconnected")
        super().all_off()


class ControllerTests(unittest.TestCase):
    def setUp(self):
        self.config = load_config()
        self.clock = Clock()
        self.hardware = FailingHardware()
        self.arm = ArmController(self.config, self.hardware, self.clock)

    def step(self, seconds=0.02):
        self.clock.now += seconds
        self.arm.tick()

    def test_boot_has_no_output_and_arm_only_enables_configured_channel(self):
        self.assertTrue(self.hardware.disabled)
        self.assertEqual(self.hardware.pulses, {})
        with self.assertRaises(ValueError):
            self.arm.command("follow", [100] * 12)
        self.arm.command("arm")
        self.assertFalse(self.hardware.disabled)
        self.assertEqual(self.hardware.pulses, {0: 1500})

    def test_speed_limit_and_mechanical_limits(self):
        self.arm.command("arm")
        self.arm.command("follow", [180] * 12)
        self.step()
        self.assertAlmostEqual(self.arm.current[0], 90.6)
        for _ in range(20):
            self.arm.command("follow", [180] * 12)
            self.step()
        self.assertEqual(self.arm.current[0], 100)
        self.assertLessEqual(self.hardware.pulses[0], 1000 + 100 / 180 * 1000)

    def test_watchdog_freezes_at_current_output(self):
        self.arm.command("arm")
        self.arm.command("follow", [100] * 12)
        self.step()
        stopped = self.arm.current.copy()
        self.step(0.51)
        self.assertEqual(self.arm.state, "hold")
        self.assertEqual(self.arm.current, stopped)
        self.assertEqual(self.arm.target, stopped)
        self.step()
        self.assertEqual(self.arm.current, stopped)

    def test_hold_stops_a_pending_move(self):
        self.arm.command("arm")
        self.arm.command("follow", [100] * 12)
        self.step()
        self.arm.command("hold")
        stopped = self.arm.current.copy()
        self.step()
        self.assertEqual(self.arm.current, stopped)

    def test_estop_latches_until_reset_then_separate_arm(self):
        self.arm.command("arm")
        self.arm.command("estop")
        self.assertTrue(self.hardware.disabled)
        self.assertEqual(self.hardware.pulses, {})
        for command, angles in (("arm", None), ("center", None), ("follow", [90] * 12)):
            with self.assertRaises(ValueError):
                self.arm.command(command, angles)
        self.arm.command("reset")
        self.assertFalse(self.arm.estopped)
        self.assertFalse(self.arm.armed)
        self.assertTrue(self.hardware.disabled)
        self.arm.command("arm")
        self.assertTrue(self.arm.armed)

    def test_open_nc_contact_stops_and_blocks_reset(self):
        self.arm.command("arm")
        self.hardware.stopped = True
        self.step()
        self.assertTrue(self.arm.estopped)
        self.assertTrue(self.hardware.disabled)
        with self.assertRaises(ValueError):
            self.arm.command("reset")
        self.hardware.stopped = False
        self.arm.command("reset")
        self.assertFalse(self.arm.armed)

    def test_i2c_failure_still_asserts_oe_and_requires_restart(self):
        self.arm.command("arm")
        self.arm.command("follow", [100] * 12)
        self.hardware.fail = True
        self.step()
        self.assertTrue(self.hardware.disabled)
        self.assertTrue(self.arm.estopped)
        self.assertFalse(self.arm.armed)
        self.assertIn("I2C", self.arm.fault)
        self.hardware.fail = False
        with self.assertRaises(ValueError):
            self.arm.command("reset")

    def test_bad_angles_cannot_change_output_or_refresh_watchdog(self):
        self.arm.command("arm")
        self.arm.command("follow", [100] * 12)
        last_command = self.arm.last_command
        self.clock.now += 0.1
        for angles in ([90] * 11, [float("nan")] * 12, [float("inf")] * 12, [True] * 12, ["90"] * 12):
            with self.subTest(angles=angles):
                with self.assertRaises(ValueError):
                    self.arm.command("follow", angles)
        self.assertEqual(self.arm.last_command, last_command)
        self.assertEqual(self.hardware.pulses, {0: 1500})

    def test_gpio_failure_still_attempts_i2c_full_off(self):
        self.arm.command("arm")

        def failing_oe(disabled):
            raise RuntimeError("GPIO disconnected")

        self.hardware.inhibit = failing_oe
        with self.assertRaises(RuntimeError):
            self.arm.command("estop")
        self.assertEqual(self.hardware.pulses, {})
        self.assertTrue(self.arm.estopped)
        self.assertIn("GPIO", self.arm.fault)

    def test_inversion_respects_center_and_physical_limits(self):
        joint = self.config["joints"][0]
        joint.update(min_deg=60, center_deg=80, max_deg=110, invert=True, speed_dps=200)
        self.arm.current[0] = 80
        self.arm.command("arm")
        self.assertAlmostEqual(self.hardware.pulses[0], 1000 + 80 / 180 * 1000)
        self.arm.command("follow", [110] * 12)
        for _ in range(4):
            self.step(0.05)
        self.assertAlmostEqual(self.hardware.pulses[0], 1000 + 60 / 180 * 1000)

    def test_close_is_idempotent_and_disables_output(self):
        self.arm.command("arm")
        self.arm.close()
        self.arm.close()
        self.assertTrue(self.hardware.disabled)
        self.assertFalse(self.arm.armed)
        with self.assertRaises(RuntimeError):
            self.arm.command("arm")

    def test_invalid_config_is_rejected_before_hardware_access(self):
        edits = (
            lambda c: c.update(i2c_address=0x80),
            lambda c: c.update(oe_gpio=2),
            lambda c: c.update(tick_hz=0),
            lambda c: c["joints"][1].update(channel=0),
            lambda c: c["joints"][0].update(center_deg=181),
            lambda c: c["joints"][0].update(speed_dps=float("nan")),
        )
        for edit in edits:
            config = copy.deepcopy(self.config)
            edit(config)
            with tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "config.json"
                path.write_text(json.dumps(config), encoding="utf-8")
                with self.assertRaises(ValueError):
                    load_config(path)


class PCA9685Tests(unittest.TestCase):
    def test_servo_timing_and_full_off_register(self):
        class Bus:
            def __init__(self):
                self.writes = []

            def write_byte_data(self, address, reg, value):
                self.writes.append((address, reg, value))

            def write_i2c_block_data(self, address, reg, values):
                self.writes.append((address, reg, values))

        bus = Bus()
        driver = PCA9685(bus)
        self.assertIn((0x40, 0xFE, 121), bus.writes)
        self.assertIn((0x40, 0xFA, [0, 0, 0, 0x10]), bus.writes)
        driver.set_pulse(0, 1500)
        # 1500us at ~50Hz is 307/4096 of a period (0x0133 counts).
        self.assertEqual(bus.writes[-1], (0x40, 0x06, [0, 0, 0x33, 1]))


if __name__ == "__main__":
    unittest.main()
