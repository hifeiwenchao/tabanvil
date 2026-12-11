"""Per-user state. SQLite transactions also protect concurrent configuration edits."""
import hashlib
import os
import secrets
import sqlite3
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError
from cryptography.fernet import Fernet

from .private_dirs import ensure_private_dir

SESSION_SECONDS = 12 * 3600
HASHER = PasswordHasher()


class Store:
    def __init__(self, config_dir: Path, data_dir: Path):
        for directory in (config_dir, data_dir):
            ensure_private_dir(directory)
        self.path = data_dir / "tabanvil.sqlite3"
        self.key_path = config_dir / "credentials.key"
        self.data_dir = data_dir
        with self.db() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS admin (
                    id INTEGER PRIMARY KEY CHECK(id=1), password_hash TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS workspaces (path TEXT PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS workspace_visits (path TEXT PRIMARY KEY, opened_ns INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS sessions (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
            """)

    @contextmanager
    def db(self):
        conn = sqlite3.connect(self.path, timeout=10)
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def initialize(self, password, paths):
        resolved = [self.workspace_path(p) for p in paths]
        if not 12 <= len(password) <= 1024:
            raise ValueError("登录密码需要 12 至 1024 个字符")
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT 1 FROM admin").fetchone():
                raise ValueError("工作台已经初始化")
            if not self.key_path.exists():
                fd, candidate = tempfile.mkstemp(dir=self.key_path.parent)
                try:
                    with os.fdopen(fd, "wb") as stream:
                        stream.write(Fernet.generate_key())
                        stream.flush()
                        os.fsync(stream.fileno())
                    try:
                        os.link(candidate, self.key_path)
                    except FileExistsError:
                        # A concurrent initializer sharing this config directory published first.
                        pass
                finally:
                    Path(candidate).unlink(missing_ok=True)
            Fernet(self.key_path.read_bytes())
            db.execute("INSERT INTO admin VALUES (1,?)", (HASHER.hash(password),))
            db.executemany("INSERT OR IGNORE INTO workspaces VALUES (?)", [(p,) for p in resolved])

    @staticmethod
    def workspace_path(path):
        resolved = Path(path).expanduser().resolve()
        if not resolved.is_dir():
            raise ValueError(f"工作目录不存在：{resolved}")
        return str(resolved)

    def record_workspace_visit(self, path):
        with self.db() as db:
            db.execute("""
                INSERT INTO workspace_visits (path, opened_ns)
                SELECT path, ? FROM workspaces WHERE path=?
                ON CONFLICT(path) DO UPDATE SET opened_ns=MAX(opened_ns, excluded.opened_ns)
            """, (time.time_ns(), path))

    def seal(self, value):
        return Fernet(self.key_path.read_bytes()).encrypt(value.encode()).decode()

    def unseal(self, value):
        return Fernet(self.key_path.read_bytes()).decrypt(value.encode()).decode()

    def login(self, password):
        with self.db() as db:
            row = db.execute("SELECT password_hash FROM admin").fetchone()
            try:
                if not row or not HASHER.verify(row[0], password):
                    return None
            except VerifyMismatchError:
                return None
            token = secrets.token_urlsafe(32)
            now = int(time.time())
            db.execute("DELETE FROM sessions WHERE expires<=?", (now,))
            db.execute("INSERT INTO sessions VALUES (?,?)", (self.digest(token), now + SESSION_SECONDS))
            return token

    @staticmethod
    def digest(token):
        return hashlib.sha256(token.encode()).hexdigest()

    def session_valid(self, token):
        if not token:
            return False
        with self.db() as db:
            return db.execute("SELECT 1 FROM sessions WHERE digest=? AND expires>?",
                              (self.digest(token), int(time.time()))).fetchone() is not None

    def logout(self, token):
        with self.db() as db:
            db.execute("DELETE FROM sessions WHERE digest=?", (self.digest(token),))
