import sys
from contextlib import asynccontextmanager

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from tabanvil.ide import close_ide, install_ide, revoke_ide_session


@pytest.fixture
def client(tmp_path, monkeypatch):
    executable = tmp_path / "fake-code-server"
    # The real process contract uses a private Unix socket and accepts CLI flags.
    executable.write_text(f"#!{sys.executable}\n" + """
import sys
from aiohttp import web

async def endpoint(request):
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
        "cookie": request.headers.get("Cookie"),
        "authorization": request.headers.get("Authorization"),
        "host": request.host,
        "body": await request.text(),
    })

app = web.Application()
app.router.add_route("*", "/{rest:.*}", endpoint)
web.run_app(app, path=sys.argv[sys.argv.index("--socket") + 1], print=None)
""")
    executable.chmod(0o700)
    monkeypatch.setenv("TABANVIL_CODE_SERVER", str(executable))

    @asynccontextmanager
    async def lifespan(app):
        yield
        await close_ide(app)

    app = FastAPI(lifespan=lifespan)
    app.state.origin = "https://testserver"
    app.state.data_dir = tmp_path
    sessions = {"secret"}
    app.state.session_valid = lambda token: token in sessions
    install_ide(app)

    @app.post("/logout-test")
    async def logout_test():
        sessions.clear()
        revoke_ide_session(app, "secret")

    with TestClient(app, base_url=app.state.origin) as browser:
        yield browser


def test_ide_requires_session_and_same_origin(client):
    assert client.get("/ide/").status_code == 401
    client.cookies.set("tabanvil_session", "secret")
    assert client.post("/ide/save", headers={"Origin": "https://other.example"}).status_code == 403
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ide/socket", headers={"Origin": "https://other.example"}):
            pass


def test_private_socket_proxy_preserves_query_body_and_redirect(client):
    client.cookies.set("tabanvil_session", "secret")
    response = client.post(
        "/ide/file%20name?folder=%2Fa%2Bb", content="content",
        headers={"Origin": "https://testserver", "Authorization": "Bearer private"},
    )
    assert response.status_code == 200, response.text
    assert response.json() == {
        "path": "/file%20name?folder=%2Fa%2Bb", "cookie": None,
        "authorization": None, "host": "testserver", "body": "content",
    }
    assert client.get("/ide/jump", follow_redirects=False).headers["location"] == "/ide/resource"


def test_websocket_binary_messages_and_logout(client):
    client.cookies.set("tabanvil_session", "secret")
    headers = {"origin": "https://testserver", "cookie": "tabanvil_session=secret"}
    with client.websocket_connect("/ide/socket", headers=headers, subprotocols=["test"]) as socket:
        assert socket.accepted_subprotocol == "test"
        socket.send_bytes(b"\x00\xfd\xff")
        assert socket.receive_bytes() == b"\x00\xfd\xff"
        assert client.post("/logout-test").is_success
        with pytest.raises(WebSocketDisconnect) as closed:
            socket.receive_bytes()
        assert closed.value.code == 1008
