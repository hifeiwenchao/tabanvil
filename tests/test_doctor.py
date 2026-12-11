import os
import shutil
import subprocess

from tabanvil.store import Store


def run_doctor(tmp_path, server):
    env = {**os.environ, "TABANVIL_CODE_SERVER": str(server),
           "PYTHONIOENCODING": "utf-8", "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
    for key in ("GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"):
        env.pop(key, None)
    return subprocess.run(
        [shutil.which("tabanvil"), "--config-dir", str(tmp_path / "cfg"),
         "--data-dir", str(tmp_path / "data"), "doctor"], env=env, capture_output=True,
        encoding="utf-8", timeout=45,
    )


def test_doctor_reports_fresh_install_without_creating_state(tmp_path):
    result = run_doctor(tmp_path, tmp_path / "absent")
    assert result.returncode == 1
    assert "tabanvil init" in result.stdout and "TABANVIL_CODE_SERVER" in result.stdout
    assert list(tmp_path.iterdir()) == []


def test_doctor_checks_registered_repos_and_real_socket(tmp_path, editor_executable):
    repo = tmp_path / "代码 & files"
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    store = Store(tmp_path / "cfg", tmp_path / "data")
    store.initialize("fixture-passphrase", [repo])
    result = run_doctor(tmp_path, editor_executable)
    assert result.returncode == 1
    assert "user.email" in result.stdout
    assert "工作目录可写" in result.stdout and "HTTP" in result.stdout
    for key, value in (("user.name", "Doctor"), ("user.email", "doctor@example.org")):
        subprocess.run(["git", "-C", str(repo), "config", key, value], check=True)
    result = run_doctor(tmp_path, editor_executable)
    assert result.returncode == 0, result.stdout + result.stderr
    assert not (tmp_path / "data/code-server").exists()
    assert list(repo.iterdir()) == [repo / ".git"]
