import asyncio
import time
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlencode, urlsplit

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from .connections import init_connections, router
from .ide import close_ide, install_ide, revoke_ide_session
from .store import SESSION_SECONDS, Store
from .workspaces import workspace_cards

STATIC = Path(__file__).with_name("static")
COOKIE = "tabanvil_session"


class Login(BaseModel):
    password: str = Field(min_length=1, max_length=1024)


def create_app(store: Store, origin: str):
    origin = origin.rstrip("/")
    authority = urlsplit(origin).netloc

    @asynccontextmanager
    async def lifespan(app):
        try:
            yield
        finally:
            await close_ide(app)

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.store = store
    app.state.origin = origin
    app.state.data_dir = store.data_dir
    app.state.session_valid = store.session_valid
    init_connections(store)

    @app.exception_handler(RequestValidationError)
    async def validation_error(request, exc):
        # Pydantic errors may contain submitted passwords or SQL.
        return JSONResponse({"detail": "参数格式有误，请检查输入"}, status_code=422)

    @app.middleware("http")
    async def protect(request: Request, call_next):
        if request.headers.get("host", "").lower() != authority.lower():
            return JSONResponse({"detail": "访问地址与配置不符"}, status_code=400)
        if request.method not in {"GET", "HEAD", "OPTIONS"} and request.headers.get("origin") != origin:
            return JSONResponse({"detail": "请求来源与工作台地址不符"}, status_code=403)
        path = request.url.path
        public = path in {"/", "/api/login"} or path.startswith("/static/")
        if not public and not store.session_valid(request.cookies.get(COOKIE)):
            mode = request.headers.get("sec-fetch-mode")
            navigation = mode == "navigate" or (mode is None and "text/html" in request.headers.get("accept", ""))
            if request.method == "GET" and (path == "/ide" or path.startswith("/ide/")) and navigation:
                original = request.scope["raw_path"].decode("ascii")
                if request.url.query:
                    original += "?" + request.url.query
                return RedirectResponse("/?" + urlencode({"return_to": original}), status_code=303,
                                        headers={"Cache-Control": "no-store"})
            return JSONResponse({"detail": "请先登录工作台"}, status_code=401)
        response = await call_next(request)
        if path == "/ide/" and request.method == "GET" and 200 <= response.status_code < 400:
            folder = request.query_params.get("folder")
            if folder:
                await run_in_threadpool(store.record_workspace_visit, folder)
        if not path.startswith("/ide/"):
            response.headers.update({
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "same-origin",
                "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
            })
        return response

    @app.get("/")
    def index():
        return FileResponse(STATIC / "index.html")

    login_lock = asyncio.Lock()
    failed_logins = deque()

    @app.post("/api/login")
    async def login(body: Login):
        now = time.monotonic()
        while failed_logins and failed_logins[0] <= now - 60:
            failed_logins.popleft()
        if login_lock.locked() or len(failed_logins) >= 10:
            return JSONResponse({"detail": "登录请求频繁，请稍后再试"}, status_code=429)
        async with login_lock:
            token = await run_in_threadpool(store.login, body.password)
        if not token:
            failed_logins.append(now)
            return JSONResponse({"detail": "登录密码有误"}, status_code=401)
        failed_logins.clear()
        response = JSONResponse({"ok": True})
        response.set_cookie(COOKIE, token, max_age=SESSION_SECONDS, httponly=True,
                            secure=origin.startswith("https://"), samesite="strict")
        return response

    @app.post("/api/logout")
    async def logout(request: Request):
        token = request.cookies[COOKIE]
        store.logout(token)
        revoke_ide_session(app, token)
        response = JSONResponse({"ok": True})
        response.delete_cookie(COOKIE)
        return response

    @app.get("/api/workspaces")
    def workspaces():
        return workspace_cards(store)

    app.include_router(router)
    install_ide(app)
    app.mount("/static", StaticFiles(directory=STATIC), name="static")
    return app
