import argparse
from getpass import getpass
import ipaddress
import os
from pathlib import Path
from urllib.parse import urlsplit

from .store import Store


def default_dir(setting, xdg, fallback):
    if value := os.getenv(setting):
        return Path(value)
    if os.name == "nt":
        base = Path(os.getenv("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
        return base / "tabanvil" / ("config" if setting == "TABANVIL_CONFIG_DIR" else "data")
    return Path(os.getenv(xdg) or Path.home() / fallback) / "tabanvil"


def loopback(host):
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def canonical_origin(value, *, allow_http=False):
    parsed = urlsplit(value)
    if (parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username is not None
            or parsed.path not in {"", "/"} or parsed.query or parsed.fragment):
        raise ValueError("--origin 需要完整的 http(s) 地址，仅包含域名和可选端口")
    if parsed.scheme == "http" and not loopback(parsed.hostname) and not allow_http:
        raise ValueError("远程访问需要 HTTPS 地址")
    host = parsed.hostname
    if ":" in host:
        host = f"[{host}]"
    port = parsed.port
    if port and port != (443 if parsed.scheme == "https" else 80):
        host += f":{port}"
    return f"{parsed.scheme}://{host}"


def main():
    parser = argparse.ArgumentParser(prog="tabanvil", description="个人开发工作台")
    parser.add_argument("--config-dir", type=Path, default=default_dir(
        "TABANVIL_CONFIG_DIR", "XDG_CONFIG_HOME", ".config"))
    parser.add_argument("--data-dir", type=Path, default=default_dir(
        "TABANVIL_DATA_DIR", "XDG_DATA_HOME", ".local/share"))
    commands = parser.add_subparsers(dest="command", required=True)
    init = commands.add_parser("init", help="设置工作台密码并登记工作目录")
    init.add_argument("paths", metavar="PATH", nargs="+")
    add = commands.add_parser("add", help="登记已有工作目录")
    add.add_argument("paths", metavar="PATH", nargs="+")
    commands.add_parser("doctor", help="检查 IDE 启动、Git 身份及工作目录写权限")
    serve = commands.add_parser("serve", help="启动工作台")
    serve.add_argument("--host", default=os.getenv("TABANVIL_HOST", "127.0.0.1"))
    serve.add_argument("--port", type=int, default=os.getenv("TABANVIL_PORT", "8765"))
    serve.add_argument("--origin", default=os.getenv("TABANVIL_ORIGIN"))
    serve.add_argument("--cert", default=os.getenv("TABANVIL_CERT"))
    serve.add_argument("--key", default=os.getenv("TABANVIL_KEY"))
    serve.add_argument("--allow-http", action="store_true", default=os.getenv("TABANVIL_ALLOW_HTTP") == "1",
                       help="允许通过指定的 HTTP 地址从远程访问工作台")
    args = parser.parse_args()
    if os.name != "nt":
        os.umask(0o077)
    try:
        if args.command == "doctor":
            from .doctor import run_doctor

            if not run_doctor(args.data_dir.expanduser()):
                parser.exit(1)
            return
        store = Store(args.config_dir.expanduser(), args.data_dir.expanduser())
        with store.db() as db:
            initialized = db.execute("SELECT 1 FROM admin").fetchone() is not None
        if args.command == "init":
            if initialized:
                raise ValueError("工作台已经初始化")
            password = getpass("设置工作台登录密码（至少 12 个字符）: ")
            if password != getpass("再次输入密码: "):
                raise ValueError("两次输入的密码不同")
            store.initialize(password, args.paths)
            print("工作台已初始化，可以运行 tabanvil serve")
            return
        if not initialized:
            raise ValueError("请先运行 tabanvil init PATH")
        if args.command == "add":
            paths = [store.workspace_path(path) for path in args.paths]
            with store.db() as db:
                db.executemany("INSERT OR IGNORE INTO workspaces VALUES (?)", [(p,) for p in paths])
            print("已登记工作目录")
            return
        from .app import create_app
        import uvicorn

        if bool(args.cert) != bool(args.key):
            raise ValueError("--cert 和 --key 需要一起指定")
        if not loopback(args.host) and not args.cert:
            if not args.allow_http:
                raise ValueError("远程监听需要指定证书，或使用 --allow-http 显式启用 HTTP")
            if not args.origin or urlsplit(args.origin).scheme != "http":
                raise ValueError("远程 HTTP 监听需要用 --origin 指定浏览器访问的 http:// 地址")
        origin = canonical_origin(args.origin or f"http://127.0.0.1:{args.port}", allow_http=args.allow_http)
        if args.cert and not origin.startswith("https://"):
            raise ValueError("指定证书时请设置 --origin https://域名:端口")
        uvicorn.run(create_app(store, origin), host=args.host, port=args.port, ssl_certfile=args.cert,
                    ssl_keyfile=args.key, proxy_headers=False, access_log=False,
                    ws_max_size=64 * 1024 * 1024)
    except (ValueError, OSError) as exc:
        parser.exit(1, f"tabanvil: {exc}\n")
