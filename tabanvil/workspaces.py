"""Workspace cards, including a read-only snapshot of each Git worktree."""
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlencode


def git_status(path):
    try:
        result = subprocess.run(
            ["git", "--no-optional-locks", "-C", str(path), "status", "--porcelain=v2",
             "--branch", "--no-ahead-behind", "--untracked-files=all", "-z"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3, check=True,
        )
    except (OSError, subprocess.SubprocessError):
        return None

    branch = oid = ""
    changed = 0
    records = iter(result.stdout.split(b"\0"))
    for record in records:
        if record.startswith(b"# branch.head "):
            branch = record.removeprefix(b"# branch.head ").decode("utf-8", "replace")
        elif record.startswith(b"# branch.oid "):
            oid = record.removeprefix(b"# branch.oid ").decode("ascii")
        elif record.startswith((b"1 ", b"2 ", b"u ", b"? ")):
            changed += 1
            if record.startswith(b"2 "):
                next(records, None)  # A rename or copy includes the old path as a second record.
    if branch == "(detached)":
        branch = "HEAD @ " + oid[:8]
    return {"branch": branch, "changed_files": changed}


def workspace_cards(store):
    with store.db() as db:
        rows = db.execute("""
            SELECT path, opened_ns FROM workspaces LEFT JOIN workspace_visits USING(path)
            ORDER BY opened_ns DESC, path
        """).fetchall()
    with ThreadPoolExecutor(max_workers=4) as pool:
        statuses = pool.map(git_status, (row["path"] for row in rows))
        return [
            {"path": path, "name": Path(path).name or path, "url": "/ide/?" + urlencode({"folder": path}),
             "last_opened_at": opened_ns // 1_000_000 if opened_ns is not None else None, "git": status}
            for (path, opened_ns), status in zip(rows, statuses)
        ]
