import os
import sqlite3
import subprocess

from fastapi import Request, Response
from fastapi.testclient import TestClient

from tabanvil import app as workbench
from tabanvil.store import Store
from tabanvil.private_dirs import ensure_private_dir
from tabanvil.workspaces import git_status


def git(path, *args):
    return subprocess.check_output(["git", "-C", str(path), *args], text=True).strip()


def test_git_summary_counts_files_and_handles_detached_head(tmp_path):
    git(tmp_path, "init", "-b", "work")
    assert git_status(tmp_path) == {"branch": "work", "changed_files": 0}
    original = tmp_path / "original"
    original.write_text("unchanged\n")
    git(tmp_path, "add", "original")
    git(tmp_path, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
        "-c", "commit.gpgsign=false", "commit", "-m", "initial")
    git(tmp_path, "mv", "original", "renamed")
    (tmp_path / "renamed").write_text("also unstaged\n")
    folder = tmp_path / "nested"
    folder.mkdir()
    for name in ["one file" if os.name == "nt" else "one\nfile", "two"]:
        (folder / name).touch()
    assert git_status(tmp_path) == {"branch": "work", "changed_files": 3}
    git(tmp_path, "checkout", "--detach")
    assert git_status(tmp_path)["branch"] == "HEAD @ " + git(tmp_path, "rev-parse", "HEAD")[:8]


def test_legacy_workspaces_order_after_ide_navigation(tmp_path, monkeypatch):
    config, data = tmp_path / "config", tmp_path / "data"
    ensure_private_dir(data)
    first, last = tmp_path / "a", tmp_path / "z & 空格"
    first.mkdir()
    last.mkdir()
    with sqlite3.connect(data / "tabanvil.sqlite3") as legacy:
        legacy.execute("CREATE TABLE workspaces (path TEXT PRIMARY KEY)")
        legacy.execute("INSERT INTO workspaces VALUES (?)", (str(first),))

    store = Store(config, data)
    password = "testing-workspaces"
    store.initialize(password, [last])
    origin = "https://dev.internal"

    def fake_ide(app):
        @app.get("/ide/")
        def editor(request: Request):
            return Response(status_code=503 if "fail" in request.query_params else 200)

    monkeypatch.setattr(workbench, "install_ide", fake_ide)

    async def close_ide(app):
        pass

    monkeypatch.setattr(workbench, "close_ide", close_ide)
    with TestClient(workbench.create_app(store, origin), base_url=origin) as client:
        client.headers["origin"] = origin
        client.post("/api/login", json={"password": password}).raise_for_status()
        items = client.get("/api/workspaces").json()
        assert [i["path"] for i in items] == [str(first), str(last)]
        assert all(i["last_opened_at"] is None and i["git"] is None for i in items)
        client.get(items[1]["url"]).raise_for_status()
        assert client.get(items[0]["url"] + "&fail=1").status_code == 503
        client.get("/ide/", params={"folder": str(tmp_path)}).raise_for_status()
    with TestClient(workbench.create_app(Store(config, data), origin), base_url=origin) as client:
        client.post("/api/login", json={"password": password}, headers={"origin": origin}).raise_for_status()
        recent, other = client.get("/api/workspaces").json()
        assert recent["path"] == str(last) and recent["last_opened_at"]
        assert other["path"] == str(first) and other["last_opened_at"] is None
