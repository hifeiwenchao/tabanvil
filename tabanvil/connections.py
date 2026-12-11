"""Saved middleware connections and authenticated workbench API routes."""
import base64
import binascii
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field, SecretStr, model_validator

from .drivers import (
    check_connection, list_mysql_objects, mysql_query, redis_keys, redis_value,
)

router = APIRouter(prefix="/api/connections")


class ConnectionDraft(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    kind: Literal["mysql", "redis"]
    host: str = Field(min_length=1, max_length=253)
    port: int = Field(ge=1, le=65535)
    username: str = Field(default="", max_length=256)
    database: str = Field(default="", max_length=256)
    environment: Literal["unspecified", "development", "test", "staging", "production"] = "unspecified"
    tls: bool = False
    password: SecretStr | None = None

    @model_validator(mode="after")
    def validate_connection(self):
        self.name = self.name.strip()
        self.host = self.host.strip()
        if not self.name or not self.host or any(c.isspace() for c in self.host):
            raise ValueError("请填写名称和主机地址")
        if self.kind == "redis" and self.database:
            if not self.database.isascii() or not self.database.isdigit() or int(self.database) > 2**31 - 1:
                raise ValueError("Redis 逻辑库须为非负整数")
        return self

    def settings(self):
        return self.model_dump(exclude={"id", "password"})


class TestDraft(ConnectionDraft):
    id: int | None = Field(default=None, gt=0)


class QueryBody(BaseModel):
    database: str | None = Field(default=None, max_length=256)
    sql: str = Field(min_length=1, max_length=1_000_000)


def init_connections(store):
    with store.db() as db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("""CREATE TABLE IF NOT EXISTS connections (
            id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, name TEXT NOT NULL,
            host TEXT NOT NULL, port INTEGER NOT NULL, username TEXT NOT NULL,
            database_name TEXT NOT NULL, tls INTEGER NOT NULL, password TEXT NOT NULL
        )""")
        if "environment" not in {row["name"] for row in db.execute("PRAGMA table_info(connections)")}:
            db.execute("ALTER TABLE connections ADD COLUMN environment TEXT NOT NULL DEFAULT 'unspecified'")


def load_row(db, connection_id):
    row = db.execute("SELECT * FROM connections WHERE id = ?", (connection_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "连接不存在")
    return row


def public(row):
    return {
        "id": row["id"], "name": row["name"], "kind": row["kind"],
        "host": row["host"], "port": row["port"], "username": row["username"],
        "database": row["database_name"], "tls": bool(row["tls"]),
        "environment": row["environment"],
        "has_password": bool(row["password"]),
    }


def load_spec(request, connection_id, kind=None):
    store = request.app.state.store
    with store.db() as db:
        row = load_row(db, connection_id)
    if kind and row["kind"] != kind:
        raise HTTPException(400, "连接类型不匹配")
    return {**public(row), "password": store.unseal(row["password"]) if row["password"] else ""}


def sealed_password(store, draft):
    if draft.password is None:
        return None
    password = draft.password.get_secret_value()
    return store.seal(password) if password else ""


@router.get("")
def list_connections(request: Request):
    with request.app.state.store.db() as db:
        return [public(row) for row in db.execute("SELECT * FROM connections ORDER BY id")]


@router.post("", status_code=201)
def create_connection(draft: ConnectionDraft, request: Request):
    store = request.app.state.store
    values = {**draft.settings(), "password": sealed_password(store, draft) or ""}
    with store.db() as db:
        record = db.execute("""INSERT INTO connections
            (name,kind,host,port,username,database_name,tls,password,environment)
            VALUES (:name,:kind,:host,:port,:username,:database,:tls,:password,:environment)""", values)
        return public(load_row(db, record.lastrowid))


@router.put("/{connection_id}")
def update_connection(connection_id: int, draft: ConnectionDraft, request: Request):
    store = request.app.state.store
    values = {**draft.settings(), "id": connection_id, "password": sealed_password(store, draft)}
    if "environment" not in draft.model_fields_set:
        values["environment"] = None
    with store.db() as db:
        db.execute("""UPDATE connections SET name=:name, kind=:kind, host=:host,
            port=:port, username=:username, database_name=:database, tls=:tls,
            password=COALESCE(:password,password), environment=COALESCE(:environment,environment)
            WHERE id=:id""", values)
        return public(load_row(db, connection_id))


@router.delete("/{connection_id}", status_code=204)
def delete_connection(connection_id: int, request: Request):
    with request.app.state.store.db() as db:
        if not db.execute("DELETE FROM connections WHERE id=?", (connection_id,)).rowcount:
            raise HTTPException(404, "连接不存在")
    return Response(status_code=204)


@router.post("/test")
def test_draft(draft: TestDraft, request: Request):
    password = ""
    if draft.password is not None:
        password = draft.password.get_secret_value()
    elif draft.id is not None:
        password = load_spec(request, draft.id)["password"]
    check_connection({**draft.settings(), "password": password})
    return {"ok": True}


@router.post("/{connection_id}/test")
def test_saved(connection_id: int, request: Request):
    check_connection(load_spec(request, connection_id))
    return {"ok": True}


@router.get("/{connection_id}/mysql/databases")
def databases(connection_id: int, request: Request):
    return {"items": list_mysql_objects(load_spec(request, connection_id, "mysql"), None)}


@router.get("/{connection_id}/mysql/tables")
def tables(connection_id: int, database: str, request: Request):
    return {"items": list_mysql_objects(load_spec(request, connection_id, "mysql"), database)}


@router.post("/{connection_id}/mysql/query")
def query(connection_id: int, body: QueryBody, request: Request):
    return mysql_query(load_spec(request, connection_id, "mysql"), body.database, body.sql)


@router.get("/{connection_id}/redis/keys")
def keys(connection_id: int, request: Request, db: int | None = Query(None, ge=0, le=2**31-1),
         pattern: str = Query("*", max_length=4096), cursor: int = Query(0, ge=0, le=2**64-1)):
    return redis_keys(load_spec(request, connection_id, "redis"), db, pattern, cursor)


@router.get("/{connection_id}/redis/value")
def value(connection_id: int, token: str, request: Request, db: int | None = Query(None, ge=0, le=2**31-1)):
    try:
        key = base64.b64decode(token, altchars=b"-_", validate=True)
    except (ValueError, binascii.Error):
        raise HTTPException(400, "无效的键标识") from None
    return redis_value(load_spec(request, connection_id, "redis"), db, key)
