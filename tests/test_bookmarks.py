from urllib.parse import parse_qs, urlsplit

from fastapi.testclient import TestClient

from tabanvil.app import create_app
from tabanvil.store import Store


def test_bookmark_redirects_only_browser_navigation(tmp_path):
    store = Store(tmp_path / "cfg", tmp_path / "data")
    origin = "https://dev.internal"
    with TestClient(create_app(store, origin), base_url=origin) as client:
        bookmark = "/ide/?folder=%2Fwork%2Fa%2Bb%20c&windowId=1"
        response = client.get(bookmark, headers={"Sec-Fetch-Mode": "navigate"}, follow_redirects=False)
        assert response.status_code == 303
        location = urlsplit(response.headers["location"])
        assert location.path == "/"
        assert parse_qs(location.query)["return_to"] == [bookmark]
        assert client.get(bookmark, headers={"Sec-Fetch-Mode": "cors", "Accept": "text/html"}).status_code == 401
        assert client.get("/api/workspaces", headers={"Accept": "text/html"}).status_code == 401
