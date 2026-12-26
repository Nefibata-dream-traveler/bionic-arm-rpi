import asyncio
import unittest

from aiohttp import WSServerHandshakeError
from aiohttp.test_utils import TestClient, TestServer

from controller import ArmController, DryRunHardware, load_config
from server import create_app


class ServerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.hardware = DryRunHardware()
        self.arm = ArmController(load_config(), self.hardware)
        self.client = TestClient(TestServer(create_app(self.arm)))
        await self.client.start_server()

    async def asyncTearDown(self):
        await self.client.close()

    async def connect(self):
        ws = await self.client.ws_connect("/ws")
        status = await ws.receive_json()
        self.assertEqual(status["state"], "disarmed")
        self.assertTrue(status["dry_run"])
        return ws

    async def reply(self, ws):
        while True:
            data = await ws.receive_json()
            if data["type"] != "status":
                return data

    async def test_page_and_scripts_are_served_without_serial_api(self):
        response = await self.client.get("/")
        html = await response.text()
        self.assertIn("RASPBERRY PI", html)
        self.assertNotIn("F407", html)
        self.assertIn('vendor/hands/hands.js', html)
        self.assertIn('vision_precision.js', html)
        script = await (await self.client.get("/app.js")).text()
        self.assertIn("WebSocket", script)
        self.assertNotIn("navigator.serial", script)
        response = await self.client.get("/config.json")
        self.assertEqual(response.status, 404)

    async def test_precision_geometry_asset_is_served(self):
        response = await self.client.get('/vision_math.js')
        self.assertEqual(response.status, 200)
        self.assertIn('class OneEuro', await response.text())

    async def test_launcher_health_reports_simulation_mode_without_claiming_control(self):
        response = await self.client.get('/healthz')
        self.assertEqual(await response.json(), {'service': 'robot-arm-rpi', 'dry_run': True})
        self.assertFalse(self.arm.armed)
        ws = await self.connect()
        await ws.close()

    async def test_arm_motion_and_disconnect_disable_outputs(self):
        ws = await self.connect()
        await ws.send_json({"id": 1, "command": "arm"})
        data = await self.reply(ws)
        self.assertTrue(data["armed"])
        self.assertEqual(data["enabled_channels"], [0])
        await ws.send_json({"id": 2, "command": "follow", "angles": [180] * 12})
        data = await self.reply(ws)
        self.assertEqual(data["targets"], [100] * 12)
        await ws.close()
        for _ in range(20):
            if self.hardware.disabled:
                break
            await asyncio.sleep(0.01)
        self.assertTrue(self.hardware.disabled)
        self.assertFalse(self.arm.armed)

    async def test_rejects_second_owner_and_cross_origin(self):
        ws = await self.connect()
        with self.assertRaises(WSServerHandshakeError) as error:
            await self.client.ws_connect("/ws")
        self.assertEqual(error.exception.status, 409)
        await ws.close()
        with self.assertRaises(WSServerHandshakeError) as error:
            await self.client.ws_connect("/ws", headers={"Origin": "https://unrelated.example"})
        self.assertEqual(error.exception.status, 403)

    async def test_malformed_input_and_latched_estop(self):
        ws = await self.connect()
        for data in ("not json", "[]", '{"id":1,"command":[]}',
                     '{"id":1,"command":"follow","angles":[90]}'):
            await ws.send_str(data)
            self.assertEqual((await self.reply(ws))["type"], "error")
        await ws.send_json({"id": 2, "command": "estop"})
        self.assertTrue((await self.reply(ws))["estopped"])
        await ws.send_json({"id": 3, "command": "arm"})
        self.assertEqual((await self.reply(ws))["type"], "error")
        await ws.send_json({"id": 4, "command": "reset"})
        data = await self.reply(ws)
        self.assertFalse(data["armed"])
        self.assertFalse(data["estopped"])
        await ws.close()

    async def test_status_updates_when_hardware_stops_without_browser_command(self):
        ws = await self.connect()
        self.hardware.stopped = True
        self.arm.tick()
        data = await ws.receive_json(timeout=1)
        self.assertEqual(data["type"], "status")
        self.assertTrue(data["estopped"])
        await ws.close()


if __name__ == "__main__":
    unittest.main()
