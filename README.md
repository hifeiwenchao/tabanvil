# tabanvil

在浏览器里继续编辑 Linux 开发机上的原仓库、提交 Git 变更，以及访问 MySQL 和 Redis。每个 Linux 用户运行一个私有实例。工作台使用 Python、FastAPI 和 SQLite，代码编辑器使用独立安装的 code-server。

## 在 Linux 开发机上安装

准备 Git、Python 3.11 或更高版本，以及可执行的 code-server 4.x。在开发机上传或克隆本项目，在含有 `pyproject.toml` 的目录中执行：

```sh
conda create -n tabanvil python=3.12 pip
conda activate tabanvil
python -m pip install .
```

安装 code-server 的用户级独立发行版，或将现有安装的可执行文件路径写入 `TABANVIL_CODE_SERVER`。安装脚本可先用 `--dry-run` 查看操作。这里由 tabanvil 在第一次打开 IDE 时启动 code-server。

```sh
curl -fsSLo /tmp/code-server-install.sh https://code-server.dev/install.sh
sh /tmp/code-server-install.sh --method=standalone
export PATH="$HOME/.local/bin:$PATH"
code-server --version
```

## 登记项目并启动

将下面的目录替换为开发机上已有的仓库。首次运行会提示设置工作台密码，可以一次登记多个目录。

```sh
tabanvil init ~/work/my-project
tabanvil serve
```

在本机访问 `http://127.0.0.1:8765`。以后用 `tabanvil add ~/work/another-project` 登记其他仓库，刷新首页即可看到。

### 连接公司网络后访问

#### 内网 IP 直连 HTTP

在开发机上将示例 IP 换成实际的内网 IP，显式开启远程 HTTP：

```sh
tabanvil serve --allow-http --host 10.20.30.40 --port 8765 \
  --origin http://10.20.30.40:8765
```

连入公司网络后，在浏览器打开 `http://10.20.30.40:8765`。HTTP 会明文传输登录密码、会话 Cookie 和代码，适用于可接受这种传输方式的可信链路。通过普通内网 IP 使用 HTTP 时，浏览器会限制需要安全上下文的功能，例如依赖 Service Worker 的 IDE 扩展视图。

#### HTTPS 直连或网关转发

将内网域名解析到开发机，使用浏览器信任的对应证书。以下示例中，用户在公司网络内打开 `https://dev.company.example:8765`：

```sh
tabanvil serve --host 0.0.0.0 --port 8765 \
  --origin https://dev.company.example:8765 \
  --cert /path/to/fullchain.pem --key /path/to/privkey.pem
```

已有 HTTPS 网关时，在本机运行 `tabanvil serve --origin https://dev.company.example`。网关转发到开发机回环地址，并保留浏览器的 Host、Origin 和 WebSocket 升级。下面是 Nginx 的 location 示例，放在对应域名的 HTTPS server 内：

```nginx
location / {
    proxy_pass http://127.0.0.1:8765;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 3600s;
}
```

在 Nginx 的 http 块添加 `map $http_upgrade $connection_upgrade { default upgrade; '' close; }`。工作台部署在域名根路径。浏览器地址与 `--origin` 必须一致。

## 部署自检

初始化后，用运行工作台的 Linux 用户及相同的 PATH、数据目录和 TABANVIL_CODE_SERVER 执行 `tabanvil doctor`。它会启动临时 IDE 检查 HTTP 响应，并检查每个工作目录的写权限和 Git 提交身份。所有检查通过时退出码为 0，失败时为 1。

## 日常操作

首页按最近打开时间排列项目，显示 Git 分支和待提交文件数。收藏 IDE 地址后，会话过期时可以重新登录并回到原地址。

- **代码和 Git**。从工作空间卡片打开项目。文件直接保存到开发机工作副本。在源代码管理视图检查差异、暂存选中的文件并提交。Git 作者、提交钩子和提交签名取决于服务运行用户的环境。IDE 终端也以该用户身份工作。登记目录用于快速打开项目，该用户的文件权限决定 IDE 可访问的范围。
- **补全**。JavaScript 和 TypeScript 使用 code-server 自带的语言功能。首次打开自己信任的仓库时，在 IDE 中确认工作区信任以启用完整语言功能。项目依赖和配置文件来自原工作目录。其他语言可在扩展视图安装兼容的语言扩展，并在开发机准备所需工具链。
- **MySQL**。保存连接时可标记开发、测试、预发布或生产环境。执行 SQL 前，按钮旁会显示环境、主机、端口和当前选择的数据库。旧连接升级后显示“未标记环境”，可在编辑连接时补充。生产查询请使用专用 MySQL 账号，仅在需要的库或表上授予 `SELECT` 权限。环境标识用于核对目标，实际权限由 MySQL 账号控制。每次提交一条语句，写操作自动提交。
- **Redis**。选择逻辑库，按模式分页查找键，查看类型、TTL 和值。工作台按类型限制预览长度，以便浏览大集合。
- **连接管理**。连接配置和加密密码保存在开发机。换浏览器或设备时，登录工作台后即可使用。中间件启用 TLS 时，开发机需信任服务端证书使用的 CA。

## systemd 用户服务

在已激活的 Conda 环境执行以下命令，得到用于服务的绝对路径：

```sh
command -v tabanvil
command -v code-server
```

创建 `~/.config/tabanvil/service.env`，示例中的路径、域名及端口需换成实际值。systemd 环境文件使用绝对路径。

```ini
PATH=/home/alice/miniconda3/envs/tabanvil/bin:/home/alice/.local/bin:/usr/local/bin:/usr/bin:/bin
TABANVIL_CODE_SERVER=/home/alice/.local/bin/code-server
TABANVIL_ORIGIN=https://dev.company.example
```

从 wheel 安装时，服务模板位于当前 Python 环境的 share/tabanvil/tabanvil.service，可用其绝对路径替换下方 deploy/tabanvil.service。以上配置供本机 HTTPS 网关转发。直接提供 HTTPS 时，另外配置 `TABANVIL_HOST`、`TABANVIL_PORT`、`TABANVIL_CERT` 和 `TABANVIL_KEY`。服务的 PATH 应包含项目使用的 Git、语言服务和提交钩子依赖。

内网 HTTP 直连时，将 `service.env` 的监听地址和访问地址设置为开发机实际 IP：

```ini
TABANVIL_ALLOW_HTTP=1
TABANVIL_HOST=10.20.30.40
TABANVIL_PORT=8765
TABANVIL_ORIGIN=http://10.20.30.40:8765
```

```sh
install -Dm644 deploy/tabanvil.service ~/.config/systemd/user/tabanvil.service
systemctl --user daemon-reload
systemctl --user enable --now tabanvil
journalctl --user -u tabanvil -f
```

需要退出 Linux 登录会话后仍提供服务时，可按公司的主机策略为该用户启用 systemd lingering（`loginctl enable-linger`）。

## 持久化、备份和升级

默认配置目录为 `~/.config/tabanvil`，数据目录为 `~/.local/share/tabanvil`，支持 XDG 路径。使用 `TABANVIL_CONFIG_DIR` 和 `TABANVIL_DATA_DIR` 可分别覆盖；这些目录应专属当前用户，权限为 0700。迁移时保留以下内容：

- 配置目录中的 `credentials.key` 用于解密连接密码。单独存放密钥备份，并限制访问。
- 数据目录中的 `tabanvil.sqlite3` 保存登录密码哈希、会话、工作区路径和连接配置。`code-server/` 保存编辑器设置和扩展。
- 代码和 Git 历史位于登记的工作目录。迁移至另一台主机时，在对应路径恢复这些目录。

备份前停止工作台（systemd 用户服务使用 `systemctl --user stop tabanvil`），复制配置、数据及工作目录。升级时在同一个环境运行 `python -m pip install --upgrade .`，然后重启服务。恢复旧连接密码需要配套的 credentials.key 备份。首版提供 Linux 原生安装，目录布局支持后续容器挂载。

## 本地开发

```sh
conda activate tabanvil
python -m pip install -e '.[test]'
python -m pytest
```

依赖版本约束见 `pyproject.toml`。开源许可证为 MIT，见 `LICENSE`。

首版验证使用 Python 3.11（Linux）和 3.12（macOS），以及 FastAPI 0.167.0、aiohttp 3.14.5、PyMySQL 1.2.4 和 redis-py 8.2.0。浏览器 IDE 的验证版本为 code-server 4.150.0。

## 自动测试与版本发布

每次推送或提交拉取请求后，GitHub Actions 会在 Linux 上用 Python 3.11 和 3.12 执行测试。发布时，先更新 `pyproject.toml` 中的版本并提交，再推送对应的 `vX.Y.Z` 标签。标签与包版本一致、两套测试通过后，工作流会将 wheel 附加到 GitHub Releases。在开发机的项目环境中执行 `python -m pip install --upgrade /path/to/tabanvil-X.Y.Z-py3-none-any.whl`，再重启服务。
