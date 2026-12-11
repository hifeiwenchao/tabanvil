import os
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi.testclient import TestClient

from tabanvil.app import create_app
from tabanvil.cli import canonical_origin, default_dir
from tabanvil.store import Store


def test_workspace_session_and_restart(tmp_path):
    config = tmp_path / "cfg"
    data = tmp_path / "data"
    workspace = tmp_path / "代码 & files"
    workspace.mkdir()
    store = Store(config, data)
    password = "only-test-password"
    store.initialize(password, [workspace])
    with pytest.raises(ValueError, match="已经初始化"):
        store.initialize("different-password", [workspace])
    origin = "https://dev.internal"
    with TestClient(create_app(store, origin), base_url=origin) as client:
        assert client.get("/api/workspaces").status_code == 401
        assert client.get("/ide/").status_code == 401
        assert client.post("/api/login", json={"password": password}).status_code == 403
        assert client.get("/", headers={"host": "foreign.test"}).status_code == 400
        client.headers["origin"] = origin
        assert client.post("/api/login", json={"password": "wrong"}).status_code == 401
        assert client.post("/api/login", json={"password": password}).status_code == 200
        token = client.cookies.get("tabanvil_session")
        workspace_item, = client.get("/api/workspaces").json()
        assert parse_qs(urlsplit(workspace_item["url"]).query)["folder"] == [str(workspace)]
        connection = {"kind": "mysql", "name": "local", "host": "localhost", "port": 3306,
                      "username": "app", "password": "secret-in-db"}
        created = client.post("/api/connections", json=connection)
        assert created.is_success, created.text
        assert connection["password"] not in created.text
        assert client.post("/api/logout").is_success
        assert not store.session_valid(token)

    with TestClient(create_app(Store(config, data), origin), base_url=origin) as client:
        client.headers["origin"] = origin
        assert client.post("/api/login", json={"password": password}).is_success
        item, = client.get("/api/connections").json()
        assert item["has_password"]
        assert connection["password"].encode() not in store.path.read_bytes()


def test_private_storage_and_public_origin(tmp_path):
    directory = tmp_path / "shared"
    directory.mkdir(mode=0o755)
    if os.name == "nt":
        import win32security as security

        acl = security.ConvertStringSecurityDescriptorToSecurityDescriptor(
            "D:P(A;OICI;FA;;;WD)", security.SDDL_REVISION_1
        ).GetSecurityDescriptorDacl()
        security.SetNamedSecurityInfo(
            str(directory), security.SE_FILE_OBJECT, security.DACL_SECURITY_INFORMATION,
            None, None, acl, None,
        )
    else:
        directory.chmod(0o755)
    with pytest.raises(ValueError, match="私有目录"):
        Store(directory, tmp_path / "state")
    with pytest.raises(ValueError, match="HTTPS"):
        canonical_origin("http://internal.example")
    assert canonical_origin("https://dev.internal:443/") == "https://dev.internal"
    assert canonical_origin("http://[::1]:8765") == "http://[::1]:8765"


def test_per_user_default_paths_and_overrides(tmp_path, monkeypatch):
    monkeypatch.delenv("TABANVIL_CONFIG_DIR", raising=False)
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg"))
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "Local"))
    args = ("TABANVIL_CONFIG_DIR", "XDG_CONFIG_HOME", ".config")
    expected = tmp_path / ("Local/tabanvil/config" if os.name == "nt" else "xdg/tabanvil")
    assert default_dir(*args) == expected
    monkeypatch.setenv("TABANVIL_CONFIG_DIR", str(tmp_path / "用户 data"))
    assert default_dir(*args) == tmp_path / "用户 data"


@pytest.mark.skipif(os.name != "nt", reason="Windows NTFS security descriptors")
def test_windows_new_files_inherit_private_acl(tmp_path):
    import win32security as security

    store = Store(tmp_path / "配置 目录", tmp_path / "数据 目录")
    store.initialize("long-enough-test-password", [tmp_path])
    for path in (store.key_path, store.path):
        info = security.GetNamedSecurityInfo(
            str(path), security.SE_FILE_OBJECT, security.DACL_SECURITY_INFORMATION
        )
        acl = info.GetSecurityDescriptorDacl()
        assert acl.GetAceCount() == 1
        assert acl.GetAce(0)[0][0] == security.ACCESS_ALLOWED_ACE_TYPE
    assert store.unseal(store.seal("secret")) == "secret"


def test_init_rejects_password_too_long_for_login(tmp_path):
    store = Store(tmp_path / "cfg", tmp_path / "data")
    with pytest.raises(ValueError, match="1024"):
        store.initialize("a" * 1025, [tmp_path])


def test_remote_http_requires_opt_in_and_preserves_origin_check(tmp_path):
    origin = "http://10.20.30.40:8765"
    assert canonical_origin(origin, allow_http=True) == origin
    store = Store(tmp_path / "cfg", tmp_path / "data")
    store.initialize("fixture-password", [tmp_path])
    with TestClient(create_app(store, origin), base_url=origin) as client:
        login = client.post("/api/login", json={"password": "fixture-password"}, headers={"origin": origin})
        assert login.is_success
        assert "secure" not in login.headers["set-cookie"].lower()
        assert client.get("/api/workspaces").is_success
        assert client.post("/api/logout", headers={"origin": "http://other.internal"}).status_code == 403
