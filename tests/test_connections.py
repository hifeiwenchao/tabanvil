import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from tabanvil.connections import init_connections, router
from tabanvil.store import Store


@pytest.fixture
def setup(tmp_path):
    store = Store(tmp_path / "config", tmp_path / "data")
    store.initialize("test-login-password", [])
    app = FastAPI()
    init_connections(store)
    app.state.store = store
    app.include_router(router)
    return TestClient(app), store


BASE = "/api/connections"
DRAFT = dict(name="Local", kind="mysql", host="localhost", port=3306,
             username="tester", password="private-test-password")


def test_connection_secret_lifecycle(setup):
    client, store = setup
    created = client.post(BASE, json=DRAFT)
    assert created.status_code == 201 and DRAFT["password"] not in created.text
    record = created.json()
    url = f"{BASE}/{record['id']}"
    public = {k: v for k, v in DRAFT.items() if k != "password"}
    assert client.put(url, json={**public, "name": "Updated"}).json()["has_password"]
    with store.db() as db:
        stored = db.execute("SELECT password FROM connections").fetchone()[0]
    assert stored != DRAFT["password"] and store.unseal(stored) == DRAFT["password"]
    assert client.get(BASE).json()[0]["name"] == "Updated"
    assert not client.put(url, json={**public, "password": ""}).json()["has_password"]
    assert client.delete(url).status_code == 204
    assert client.get(BASE).json() == []
    assert client.put(url, json=public).status_code == 404


def test_driver_guard_and_invalid_db(setup):
    client, _ = setup
    url = f"{BASE}/{client.post(BASE, json=DRAFT).json()['id']}"
    assert client.get(url + "/redis/keys").status_code == 400
    assert client.post(BASE, json={**DRAFT, "kind": "redis", "database": "-1"}).status_code == 422


def test_draft_test_reuses_password_without_saving(setup, monkeypatch):
    client, _ = setup
    record = client.post(BASE, json=DRAFT).json()
    seen = []
    monkeypatch.setattr("tabanvil.connections.check_connection", lambda spec: seen.append(spec))
    edit = {k: v for k, v in DRAFT.items() if k != "password"}
    assert client.post(BASE + "/test", json={**edit, "name": "Unsaved", "id": record["id"]}).status_code == 200
    assert seen[0]["password"] == DRAFT["password"]
    assert client.get(BASE).json()[0]["name"] == "Local"


def test_mysql_environment_survives_legacy_edits_and_restart(setup):
    client, store = setup
    draft = {**DRAFT, "environment": "production"}
    saved = client.post(BASE, json=draft).json()
    assert saved["environment"] == "production"
    url = f"{BASE}/{saved['id']}"
    assert client.put(url, json=DRAFT).json()["environment"] == "production"
    assert client.put(url, json={**DRAFT, "environment": "development"}).json()["environment"] == "development"
    assert client.put(url, json={**DRAFT, "environment": "other"}).status_code == 422
    init_connections(store)
    assert client.get(BASE).json()[0]["environment"] == "development"


def test_legacy_connections_upgrade_without_guessing_environment(tmp_path):
    store = Store(tmp_path / "config", tmp_path / "data")
    with store.db() as db:
        db.execute("""CREATE TABLE connections (
            id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, name TEXT NOT NULL,
            host TEXT NOT NULL, port INTEGER NOT NULL, username TEXT NOT NULL,
            database_name TEXT NOT NULL, tls INTEGER NOT NULL, password TEXT NOT NULL
        )""")
        db.execute("""INSERT INTO connections VALUES
            (25,'mysql','prod', 'prod.example',3306,'reader','books',1,'ciphertext')""")
    init_connections(store)
    init_connections(store)
    with store.db() as db:
        row = db.execute("SELECT * FROM connections WHERE id=25").fetchone()
        assert row["environment"] == "unspecified"
        assert row["password"] == "ciphertext"
