"""Short-lived database clients. The caller selects the database for each operation."""
import base64
import ssl
from contextlib import contextmanager
from datetime import date, time, timedelta
from decimal import Decimal

import pymysql
import redis
from fastapi import HTTPException
from redis.backoff import NoBackoff
from redis.retry import Retry

MYSQL_ROWS = 200
REDIS_ITEMS = 50
VALUE_BYTES = 4096


@contextmanager
def mysql(spec, database=None):
    try:
        with pymysql.connect(
            host=spec["host"], port=spec["port"], user=spec["username"],
            password=spec["password"], database=(spec["database"] if database is None else database) or None,
            ssl=ssl.create_default_context() if spec["tls"] else None,
            ssl_disabled=not spec["tls"], autocommit=True, charset="utf8mb4",
            connect_timeout=5, read_timeout=15, write_timeout=15,
            init_command=f"SET SESSION SQL_SELECT_LIMIT={MYSQL_ROWS + 1}",
        ) as connection:
            yield connection
    except (pymysql.MySQLError, OSError, ValueError, UnicodeError) as exc:
        code = exc.args[0] if exc.args and isinstance(exc.args[0], int) else None
        if code in (1044, 1045, 1698):
            detail = "MySQL 拒绝访问，请检查账号、密码和数据库权限"
        elif isinstance(exc, (pymysql.ProgrammingError, pymysql.IntegrityError, pymysql.DataError)):
            detail = f"MySQL 执行失败（错误码 {code}），请检查 SQL 和数据约束"
        else:
            detail = f"MySQL 请求失败，请检查地址、库名及 TLS 设置（{code or '连接错误'}）"
        raise HTTPException(400, detail) from None


@contextmanager
def redis_client(spec, db=None):
    options = {}
    if spec["tls"]:
        options.update(ssl=True, ssl_cert_reqs="required", ssl_check_hostname=True)
    try:
        with redis.Redis(
            host=spec["host"], port=spec["port"], username=spec["username"] or None,
            password=spec["password"] or None, db=int(spec["database"] or 0) if db is None else db,
            socket_timeout=8, socket_connect_timeout=5, retry=Retry(NoBackoff(), 0),
            protocol=2, **options,
        ) as client:
            yield client
    except redis.AuthenticationError:
        raise HTTPException(400, "Redis 拒绝访问，请检查账号和密码") from None
    except (redis.RedisError, OSError, ValueError):
        raise HTTPException(400, "Redis 请求失败，请检查地址、逻辑库、命令权限及 TLS 设置") from None


def check_connection(spec):
    if spec["kind"] == "mysql":
        with mysql(spec) as connection:
            connection.ping(reconnect=False)
    else:
        with redis_client(spec) as client:
            client.ping()


def list_mysql_objects(spec, database):
    # The driver selects the schema through its connection options.
    with mysql(spec, database or "") as connection, connection.cursor() as cur:
        cur.execute("SET SESSION SQL_SELECT_LIMIT=DEFAULT")
        cur.execute("SHOW DATABASES" if database is None else "SHOW TABLES")
        return [row[0] for row in cur]


def display_bytes(value):
    try:
        return value.decode("utf-8")
    except UnicodeDecodeError:
        return "base64:" + base64.b64encode(value).decode("ascii")


def sql_cell(value):
    if isinstance(value, bytes):
        return display_bytes(value[:VALUE_BYTES])
    if isinstance(value, str):
        return value[:VALUE_BYTES]
    if isinstance(value, (Decimal, date, time, timedelta)):
        return str(value)
    if isinstance(value, int) and abs(value) > 2**53 - 1:
        return str(value)
    return value


def mysql_query(spec, database, sql):
    # PyMySQL omits CLIENT.MULTI_STATEMENTS, leaving single-statement parsing to MySQL.
    with mysql(spec, database) as connection, connection.cursor(pymysql.cursors.SSCursor) as cur:
        cur.execute(sql)
        if cur.description is None:
            return {"columns": [], "rows": [], "affected": cur.rowcount, "truncated": False}
        preview = []
        truncated = False
        for index, row in enumerate(cur):
            if index == MYSQL_ROWS:
                truncated = True
                break
            truncated |= any(isinstance(v, (str, bytes)) and len(v) > VALUE_BYTES for v in row)
            preview.append([sql_cell(v) for v in row])
        return {"columns": [column[0] for column in cur.description], "rows": preview,
                "affected": None, "truncated": truncated}


def redis_keys(spec, db, pattern, cursor):
    with redis_client(spec, db) as client:
        next_cursor, keys = client.scan(cursor, match=pattern, count=REDIS_ITEMS)
    return {"cursor": str(next_cursor), "keys": [
        {"key": display_bytes(key), "token": base64.urlsafe_b64encode(key).decode("ascii")}
        for key in keys
    ]}


def redis_value(spec, db, key):
    # SCAN-family COUNT is a hint. Small packed containers can arrive in one batch.
    clipped = False

    def preview_bytes(item):
        nonlocal clipped
        if len(item) > VALUE_BYTES:
            clipped = True
        return display_bytes(item[:VALUE_BYTES])

    with redis_client(spec, db) as client:
        kind = client.type(key).decode("ascii")
        ttl = client.ttl(key)
        if kind == "none" or ttl == -2:
            raise HTTPException(404, "键已过期或已删除")
        if kind == "string":
            value = preview_bytes(client.getrange(key, 0, VALUE_BYTES))
        elif kind == "list":
            items = client.lrange(key, 0, REDIS_ITEMS)
            clipped = len(items) > REDIS_ITEMS
            value = [preview_bytes(v) for v in items[:REDIS_ITEMS]]
        elif kind == "hash":
            cursor, fields = client.hscan(key, count=REDIS_ITEMS)
            clipped = bool(cursor) or len(fields) > REDIS_ITEMS
            value = [[preview_bytes(k), preview_bytes(v)] for k, v in list(fields.items())[:REDIS_ITEMS]]
        elif kind == "set":
            cursor, items = client.sscan(key, count=REDIS_ITEMS)
            clipped = bool(cursor) or len(items) > REDIS_ITEMS
            value = [preview_bytes(v) for v in items[:REDIS_ITEMS]]
        elif kind == "zset":
            items = client.zrange(key, 0, REDIS_ITEMS, withscores=True)
            clipped = len(items) > REDIS_ITEMS
            value = [[preview_bytes(k), str(score)] for k, score in items[:REDIS_ITEMS]]
        elif kind == "stream":
            items = client.xrange(key, count=REDIS_ITEMS + 1)
            clipped = len(items) > REDIS_ITEMS
            value = []
            for entry_id, fields in items[:REDIS_ITEMS]:
                clipped |= len(fields) > REDIS_ITEMS
                value.append([preview_bytes(entry_id), [
                    [preview_bytes(k), preview_bytes(v)] for k, v in list(fields.items())[:REDIS_ITEMS]
                ]])
        else:
            value = None
    return {"type": kind, "ttl": ttl, "value": value, "truncated": clipped}
