"""Run code-server privately and expose it inside the authenticated workbench."""

import asyncio
import os
import secrets
import signal
import tempfile
from collections import defaultdict
from contextlib import suppress
from pathlib import Path
from urllib.parse import urlsplit

import aiohttp
from fastapi import FastAPI, HTTPException, Request, WebSocket
from starlette.responses import StreamingResponse
from yarl import URL


COOKIE = "tabanvil_session"
PREFIX = "/ide"
HOP_HEADERS = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailer", "transfer-encoding", "upgrade",
}


class Editor:
    def __init__(self, data_dir: Path):
        self.data_dir = data_dir / "code-server"
        self.lock = asyncio.Lock()
        self.process = None
        self.runtime = None
        self.client = None
        self.sessions = defaultdict(set)

    async def upstream(self) -> aiohttp.ClientSession:
        async with self.lock:
            if self.process and self.process.returncode is None and self.client:
                return self.client
            await self.stop()
            self.data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            windows = os.name == "nt"
            # AF_UNIX addresses must stay short on macOS/Linux.
            self.runtime = tempfile.TemporaryDirectory(prefix="tabanvil-", dir=None if windows else "/tmp")
            config = Path(self.runtime.name) / "config.yaml"
            config.write_text("{}\n")
            binary = os.environ.get("TABANVIL_CODE_SERVER", "code-server")
            args = ["--config", str(config), "--user-data-dir", str(self.data_dir / "user"),
                    "--extensions-dir", str(self.data_dir / "extensions"),
                    "--disable-proxy", "--disable-telemetry", "--disable-update-check"]
            headers = {}
            try:
                if windows:
                    from .windows_editor import WindowsEditorProcess

                    pipe = r"\\.\pipe\tabanvil-" + secrets.token_hex(24)
                    # code-server accepts the configured hash as its session cookie.
                    # Only the workbench sends it; the browser uses its own session.
                    secret = secrets.token_hex(32)
                    env = {**os.environ, "HASHED_PASSWORD": secret, "CODE_SERVER_COOKIE_SUFFIX": "tabanvil"}
                    headers["Cookie"] = f"code-server-session-tabanvil={secret}"
                    args.extend(["--socket", pipe, "--session-socket", pipe + "-session", "--auth", "password"])
                    self.process = WindowsEditorProcess(binary, args, env)
                    connector = aiohttp.NamedPipeConnector(path=pipe)
                else:
                    socket = str(Path(self.runtime.name) / "ide.sock")
                    self.process = await asyncio.create_subprocess_exec(
                        binary, *args, "--socket", socket, "--socket-mode", "0600", "--auth", "none",
                        start_new_session=True,
                    )
                    connector = aiohttp.UnixConnector(path=socket)
                self.client = aiohttp.ClientSession(
                    connector=connector, headers=headers, cookie_jar=aiohttp.DummyCookieJar(),
                    auto_decompress=False,
                    timeout=aiohttp.ClientTimeout(total=None, sock_connect=10),
                )
                async with asyncio.timeout(30):
                    while True:
                        if self.process.returncode is not None:
                            raise OSError("code-server exited during startup")
                        try:
                            async with self.client.get("http://localhost/healthz", allow_redirects=False):
                                break
                        except aiohttp.ClientConnectionError:
                            await asyncio.sleep(0.05)
                return self.client
            except (OSError, TimeoutError) as error:
                await self.stop()
                raise HTTPException(503, "无法启动 code-server，请检查安装路径和服务日志") from error
            except asyncio.CancelledError:
                await self.stop()
                raise

    async def stop(self):
        if self.client:
            await self.client.close()
            self.client = None
        if self.process and os.name == "nt":
            await asyncio.to_thread(self.process.stop)
        elif self.process and self.process.returncode is None:
            with suppress(ProcessLookupError):
                os.killpg(self.process.pid, signal.SIGTERM)
            try:
                await asyncio.wait_for(self.process.wait(), timeout=5)
            except TimeoutError:
                with suppress(ProcessLookupError):
                    os.killpg(self.process.pid, signal.SIGKILL)
                await self.process.wait()
        self.process = None
        if self.runtime:
            self.runtime.cleanup()
            self.runtime = None


def _url(connection):
    raw_path = connection.scope["raw_path"].decode("ascii")[len(PREFIX):]
    query = connection.scope["query_string"].decode("ascii")
    return URL("http://localhost" + raw_path + ("?" + query if query else ""), encoded=True)


def _upstream_headers(connection):
    # Forward browser representation/range headers. Keep credentials and any client-supplied
    # forwarding or hop-by-hop headers inside the workbench.
    allowed = {
        "accept", "accept-encoding", "accept-language", "cache-control", "content-type",
        "content-encoding", "if-none-match", "if-modified-since", "if-range", "range",
        "user-agent", "origin", "vscode-client-name", "vscode-client-version",
    }
    headers = {k: v for k, v in connection.headers.items() if k.lower() in allowed}
    origin = urlsplit(connection.app.state.origin)
    headers.update({"Host": origin.netloc, "X-Forwarded-Host": origin.netloc, "X-Forwarded-Proto": origin.scheme})
    return headers


async def _proxy_http(request: Request):
    if not request.app.state.session_valid(request.cookies.get(COOKIE)):
        raise HTTPException(401, "请先登录工作台")
    if request.method not in {"GET", "HEAD", "OPTIONS"} and request.headers.get("origin") != request.app.state.origin:
        raise HTTPException(403, "请求来源无效")
    client = await request.app.state.editor.upstream()
    try:
        response = await client.request(
            request.method, _url(request), headers=_upstream_headers(request),
            data=request.stream() if request.method not in {"GET", "HEAD", "OPTIONS"} else None,
            allow_redirects=False,
        )
    except (aiohttp.ClientError, TimeoutError) as error:
        raise HTTPException(502, "无法连接到 IDE") from error
    blocked = HOP_HEADERS | {"set-cookie"} | {
        name.strip().lower() for name in response.headers.get("Connection", "").split(",")
    }
    headers = {k: v for k, v in response.headers.items() if k.lower() not in blocked}
    location = response.headers.get("Location", "")
    if location.startswith("/") and not location.startswith("//"):
        headers["Location"] = PREFIX + location

    async def body():
        try:
            async for chunk in response.content.iter_chunked(65536):
                yield chunk
        finally:
            response.close()

    return StreamingResponse(body(), status_code=response.status, headers=headers)


async def _browser_to_ide(browser, upstream):
    while True:
        message = await browser.receive()
        if message["type"] == "websocket.disconnect":
            return
        if message.get("bytes") is not None:
            await upstream.send_bytes(message["bytes"])
        else:
            await upstream.send_str(message["text"])


async def _ide_to_browser(upstream, browser):
    async for message in upstream:
        if message.type == aiohttp.WSMsgType.BINARY:
            await browser.send_bytes(message.data)
        elif message.type == aiohttp.WSMsgType.TEXT:
            await browser.send_text(message.data)


async def _expiry(app, token, signal_event):
    while app.state.session_valid(token):
        try:
            await asyncio.wait_for(signal_event.wait(), timeout=5)
            return
        except TimeoutError:
            continue


async def _proxy_websocket(browser: WebSocket):
    app = browser.app
    token = browser.cookies.get(COOKIE)
    if not app.state.session_valid(token) or browser.headers.get("origin") != app.state.origin:
        await browser.close(code=1008)
        return
    editor = app.state.editor
    revoked = asyncio.Event()
    editor.sessions[token].add(revoked)
    tasks = []
    try:
        client = await editor.upstream()
        async with client.ws_connect(
            _url(browser), headers=_upstream_headers(browser),
            protocols=browser.scope.get("subprotocols", []), max_msg_size=0,
        ) as upstream:
            if revoked.is_set() or not app.state.session_valid(token):
                await browser.close(code=1008)
                return
            await browser.accept(subprotocol=upstream.protocol)
            expiry = asyncio.create_task(_expiry(app, token, revoked))
            tasks = [expiry, asyncio.create_task(_browser_to_ide(browser, upstream)),
                     asyncio.create_task(_ide_to_browser(upstream, browser))]
            try:
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
            await browser.close(code=1008 if expiry in done else 1000)
    except (aiohttp.ClientError, HTTPException, OSError, TimeoutError):
        await browser.close(code=1011)
    finally:
        editor.sessions[token].discard(revoked)
        if not editor.sessions[token]:
            del editor.sessions[token]


def revoke_ide_session(app: FastAPI, token: str):
    for signal_event in app.state.editor.sessions.get(token, ()):
        signal_event.set()


def install_ide(app: FastAPI):
    app.state.editor = Editor(app.state.data_dir)
    path = PREFIX + "/{path:path}"
    app.add_api_route(path, _proxy_http, methods=["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"], include_in_schema=False)
    app.add_api_websocket_route(path, _proxy_websocket)


async def close_ide(app: FastAPI):
    await app.state.editor.stop()
