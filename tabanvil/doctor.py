"""Run deployment checks using the same user and environment as the workbench."""
import asyncio
from contextlib import closing
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile

import aiohttp
from fastapi import HTTPException

from .ide import Editor


async def check_editor():
    with tempfile.TemporaryDirectory(prefix="tabanvil-doctor-", dir="/tmp") as directory:
        editor = Editor(Path(directory))
        try:
            client = await editor.upstream()
            async with client.get("http://localhost/healthz", timeout=aiohttp.ClientTimeout(total=10),
                                  allow_redirects=False) as response:
                if response.status != 200:
                    return False, f"code-server 健康检查返回 HTTP {response.status}，请检查安装版本"
                return True, "code-server 已启动，私有套接字 HTTP 检查通过"
        except (HTTPException, aiohttp.ClientError, OSError, TimeoutError):
            return False, "code-server 启动或 HTTP 检查失败，请检查 TABANVIL_CODE_SERVER、PATH 和上方进程日志"
        finally:
            await editor.stop()


def workspaces(data_dir):
    database = data_dir / "tabanvil.sqlite3"
    uri = database.resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        if not db.execute("SELECT 1 FROM admin").fetchone():
            raise ValueError("工作台尚未初始化")
        return [Path(row[0]) for row in db.execute("SELECT path FROM workspaces ORDER BY path")]


def workspace_checks(path, git):
    try:
        with tempfile.NamedTemporaryFile(dir=path, prefix=".tabanvil-doctor-") as probe:
            probe.write(b"ok")
            probe.flush()
        yield True, f"工作目录可写：{path}"
    except OSError as exc:
        yield False, f"请检查工作目录是否存在及用户写权限：{path}（{exc.strerror}）"
    if not git or not path.is_dir():
        return
    try:
        for identity in ("GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"):
            subprocess.run([git, "-c", "user.useConfigOnly=true", "var", identity],
                           cwd=path, capture_output=True, timeout=5, check=True)
        yield True, f"Git 作者和提交者身份可用：{path}"
    except (OSError, subprocess.SubprocessError):
        yield False, f"Git 身份检查失败：{path}。请在服务用户环境中配置 git config user.name 和 user.email"


def deployment_checks(data_dir):
    yield asyncio.run(check_editor())
    git = shutil.which("git")
    if not git:
        yield False, "未找到 Git，请安装并添加到服务用户的 PATH"
    try:
        paths = workspaces(data_dir)
    except (sqlite3.Error, ValueError, OSError):
        yield False, f"无法读取已初始化的工作台：{data_dir}。请检查数据目录或运行 tabanvil init PATH"
        return
    for path in paths:
        yield from workspace_checks(path, git)


def run_doctor(data_dir):
    success = True
    for passed, message in deployment_checks(data_dir):
        print(f"[{'通过' if passed else '失败'}] {message}")
        success = success and passed
    return success
