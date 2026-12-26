"""Serve the browser console and send its commands directly to PCA9685."""

import argparse
import asyncio
import json
from pathlib import Path
from urllib.parse import urlsplit
from contextlib import suppress

from aiohttp import web, WSMsgType

from controller import DEFAULT_CONFIG, create_controller

WEB_ROOT = Path(__file__).with_name("web")
CONTROLLER = web.AppKey("controller", object)
SESSION = web.AppKey("session", dict)


def create_app(controller):
    app = web.Application(client_max_size=4096)
    app[CONTROLLER] = controller
    app[SESSION] = {"owner": None}

    async def index(request):
        return web.FileResponse(WEB_ROOT / "index.html")

    async def asset(request):
        return web.FileResponse(WEB_ROOT / request.match_info["name"])

    async def health(request):
        status = controller.snapshot()
        return web.json_response({"service": "robot-arm-rpi", "dry_run": status["dry_run"]})

    async def websocket(request):
        origin = request.headers.get("Origin")
        if origin and urlsplit(origin).netloc != request.host:
            raise web.HTTPForbidden(text="Use the console served by this Raspberry Pi")
        if app[SESSION]["owner"] is not None:
            raise web.HTTPConflict(text="Another console already owns this controller")
        ws = web.WebSocketResponse(heartbeat=2, max_msg_size=4096)
        # Claim before prepare() yields, so simultaneous connections cannot both win.
        app[SESSION]["owner"] = ws
        reporter = None

        async def report_status():
            while not ws.closed:
                await asyncio.sleep(0.2)
                await ws.send_json({"type": "status", **controller.snapshot()})

        try:
            await ws.prepare(request)
            await ws.send_json({"type": "status", **controller.snapshot()})
            reporter = asyncio.create_task(report_status())
            async for message in ws:
                if message.type == WSMsgType.TEXT:
                    request_id = None
                    try:
                        data = json.loads(message.data)
                        if not isinstance(data, dict):
                            raise ValueError("command must be a JSON object")
                        request_id = data.get("id")
                        if type(request_id) is not int or not 0 <= request_id <= 2**31 - 1:
                            request_id = None
                            raise ValueError("id must be an integer from 0 to 2147483647")
                        command = data.get("command")
                        if not isinstance(command, str):
                            raise ValueError("command must be a string")
                        await asyncio.to_thread(controller.command, command, data.get("angles"))
                        await ws.send_json({"type": "ack", "id": request_id, **controller.snapshot()})
                    except (ValueError, TypeError, OSError, RuntimeError) as exc:
                        await ws.send_json({"type": "error", "id": request_id, "message": str(exc),
                                            **controller.snapshot()})
                elif message.type == WSMsgType.ERROR:
                    break
        finally:
            if reporter is not None:
                reporter.cancel()
                with suppress(asyncio.CancelledError, ConnectionError):
                    await reporter
            try:
                # A disconnected console cannot leave active motion behind.
                await asyncio.to_thread(controller.command, "disarm")
            finally:
                app[SESSION]["owner"] = None
        return ws

    async def shutdown(application):
        if application[SESSION]["owner"] is not None:
            await application[SESSION]["owner"].close(code=1001, message=b"Server stopping")

    async def cleanup(application):
        await asyncio.to_thread(controller.close)

    app.router.add_get("/", index)
    app.router.add_get("/healthz", health)
    if (WEB_ROOT / 'vendor').is_dir():
        app.router.add_static('/vendor/', WEB_ROOT / 'vendor', show_index=False, follow_symlinks=False)
    app.router.add_get("/ws", websocket)
    app.router.add_get(r"/{name:app\.js|vision_app2\.js|vision_precision\.js|vision_math\.js|styles\.css}", asset)
    app.on_shutdown.append(shutdown)
    app.on_cleanup.append(cleanup)
    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    parser.add_argument("--dry-run", action="store_true", help="No GPIO or I2C access")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8080)
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535")
    controller = create_controller(args.config, args.dry_run)
    print("DRY RUN: no physical outputs" if args.dry_run else "PCA9685 ready; outputs disabled until armed")
    try:
        web.run_app(create_app(controller), host=args.host, port=args.port)
    finally:
        controller.close()


if __name__ == "__main__":
    main()
