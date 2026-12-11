import json
import os
import sys

import pytest


@pytest.fixture
def editor_executable(tmp_path):
    """Standalone stub serving the same local transport as the code-server process."""
    script = tmp_path / "editor-stub"
    script.write_text(f"#!{sys.executable}\n" + '''
import asyncio
import os
import sys
from aiohttp import web

async def endpoint(request):
    cookie = request.headers.get("Cookie")
    if os.name == "nt":
        expected = "code-server-session-tabanvil=" + os.environ["HASHED_PASSWORD"]
        if cookie != expected:
            raise web.HTTPUnauthorized()
        cookie = None
    if request.path == "/socket":
        socket = web.WebSocketResponse(protocols=["test"])
        await socket.prepare(request)
        async for message in socket:
            await socket.send_bytes(message.data)
        return socket
    if request.path == "/jump":
        raise web.HTTPFound("/resource")
    return web.json_response({
        "path": request.raw_path,
        "cookie": cookie,
        "authorization": request.headers.get("Authorization"),
        "host": request.host,
        "body": await request.text(),
    })

async def main():
    app = web.Application()
    app.router.add_route("*", "/{rest:.*}", endpoint)
    runner = web.AppRunner(app)
    await runner.setup()
    path = sys.argv[sys.argv.index("--socket") + 1]
    site = web.NamedPipeSite(runner, path) if os.name == "nt" else web.UnixSite(runner, path)
    await site.start()
    await asyncio.Event().wait()

asyncio.run(main())
''', encoding="utf-8")
    if os.name != "nt":
        script.chmod(0o700)
        return script
    # Windows cannot execute a shebang. Use the same Node entry point shape as
    # the real installation; its Python child also exercises job-tree cleanup.
    launcher = tmp_path / "entry.js"
    launcher.write_text(
        'require("node:child_process").spawnSync(' + json.dumps(sys.executable) + ', ['
        + json.dumps(str(script)) + ', ...process.argv.slice(2)], {stdio:"inherit"});',
        encoding="utf-8",
    )
    return launcher
