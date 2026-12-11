"""Exercise the installed CLI and real code-server on a native host."""
import http.cookiejar
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
from urllib.error import URLError
from urllib.parse import urlencode
from urllib.request import build_opener, HTTPCookieProcessor, Request

from tabanvil.store import Store


def main():
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        workspace = root / "代码 & files"
        workspace.mkdir()
        config, data = root / "config", root / "data"
        store = Store(config, data)
        password = "platform-smoke-password"
        store.initialize(password, [workspace])
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        origin = f"http://127.0.0.1:{port}"
        server = subprocess.Popen([
            shutil.which("tabanvil"), "--config-dir", str(config), "--data-dir", str(data),
            "serve", "--host", "127.0.0.1", "--port", str(port), "--origin", origin,
        ], creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0)
        browser = build_opener(HTTPCookieProcessor(http.cookiejar.CookieJar()))
        try:
            deadline = time.monotonic() + 30
            while True:
                try:
                    with browser.open(origin, timeout=2) as response:
                        assert response.status == 200
                    break
                except URLError:
                    if server.poll() is not None or time.monotonic() > deadline:
                        raise
                    time.sleep(0.2)
            login = Request(origin + "/api/login", json.dumps({"password": password}).encode(),
                            {"Content-Type": "application/json", "Origin": origin})
            with browser.open(login) as response:
                assert json.load(response)["ok"]
            with browser.open(origin + "/ide/healthz", timeout=90) as response:
                assert "status" in json.load(response)
            with browser.open(origin + "/ide/?" + urlencode({"folder": str(workspace)}), timeout=90) as response:
                assert "vscode-workbench-web-configuration" in response.read().decode()
            print("Installed CLI, session, editor health and workspace HTML verified.", flush=True)
        finally:
            if os.name == "nt":
                subprocess.run(["taskkill", "/pid", str(server.pid), "/t", "/f"], check=False)
            else:
                server.terminate()
            server.wait(timeout=30)


if __name__ == "__main__":
    main()
