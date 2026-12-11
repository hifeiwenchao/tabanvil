# tabanvil

在自己的开发机上打开一个浏览器 IDE，继续编辑原来的 Git 工作副本，并在同一个窗口查看 MySQL 和 Redis。服务端采用 TypeScript 和 Node.js，编辑器从固定版本的 code-server 源码构建。

## 在开发机上使用

### macOS 用 Homebrew 安装

首次安装先添加项目的 tap。支持 `brew trust` 的 Homebrew 版本需要信任这个配方。

```sh
brew tap hifeiwenchao/tabanvil https://github.com/hifeiwenchao/tabanvil.git
if brew command trust >/dev/null 2>&1; then brew trust --formula hifeiwenchao/tabanvil/tabanvil; fi
brew install tabanvil
tabanvil
```

配方从固定的开发提交构建，并自动准备 Node.js 和 code-server。首次运行会打开设置页面。以后可用 `brew update` 和 `brew upgrade tabanvil` 升级。已注册后台服务时，升级后执行 `tabanvil service install` 立即切换到新版，再用 `tabanvil service status` 查看状态。卸载前先执行 `tabanvil service uninstall` 移除已注册的后台服务，再执行 `brew uninstall tabanvil`。

### 使用解压包

下载与你的开发机系统和 CPU 对应的 **CI 测试包**，解压到自己的应用目录。包内包含启动器、Node.js、定制编辑器和工作台扩展。Git 提交使用开发机已有的 Git 和身份配置。

macOS 的 CI 压缩包用于开发验证。通过浏览器下载后，Gatekeeper 可能拦截编辑器原生组件。供其他 Mac 直接安装的 DMG 需要 Developer ID 签名并通过 Apple 公证。[macOS 分发构建说明](docs/macos-signing.md)

- Linux 或 macOS，在解压目录运行 `./bin/tabanvil`。
- Windows x64，双击 `bin\tabanvil.cmd`，也可从 PowerShell 运行 `.\bin\tabanvil.cmd`。

首次启动自动打开本机设置页面，同时在终端打印带一次性凭据的地址。浏览开发机目录或手动填写项目的完整路径，设置至少 6 个字符的登录密码，按需设置端口。工作台默认监听所有 IPv4 接口（0.0.0.0），浏览器可使用任一可达的开发机 IP 或主机名。如只需本机访问，可在首次启动时运行 `tabanvil serve --host 127.0.0.1 --port 9876`。端口被占用时可在原页面改端口重试。设置页会验证工作台已启动，再显示访问链接。勾选“注册后台服务”后，显示成功即可关闭终端。前台运行时需保持启动器运行。

### 管理后台服务

已初始化的开发机可在固定的解压目录中运行以下命令。Windows 将 `./bin/tabanvil` 换成 `.\bin\tabanvil.cmd`。

```sh
./bin/tabanvil service install
./bin/tabanvil service status
./bin/tabanvil service uninstall
```

安装会启用并启动服务。状态命令显示启动方式、监听地址和可复制的访问地址，并实际探测本机后台登录页。默认配置分别列出本机地址和各网络接口的 IPv4 地址，远程设备可选择其能连通的地址。通过公司网络访问时，可在另一台已连接公司网络的设备上用显示的地址打开工作台。卸载会保留工作目录和工作台数据。

macOS 使用当前账号的 LaunchAgent，Windows 使用当前账号的登录计划任务。两者在账号登录时启动；锁屏后开发机需保持唤醒才能远程访问。Linux 使用 systemd 用户服务，可启用 linger 实现无人登录时启动。

### 没有桌面的 Linux 开发机

```sh
./bin/tabanvil init --workspace /home/me/work/project
./bin/tabanvil service install
```

在固定的解压目录中，用开发机上拥有项目文件的账号运行以上命令。如果已经完成初始化，停止前台运行的 tabanvil，直接执行第二条命令。它会注册并立即启动当前账号的 systemd 用户服务，以后登录时自动启动。移动或更换安装目录后，在新目录再次运行安装命令。

需要开发机开机后、账号尚未登录时也能远程访问，可执行一次 `loginctl enable-linger "$(id -un)"`。系统要求授权时请联系管理员。

```sh
systemctl --user status tabanvil.service
systemctl --user restart tabanvil.service
journalctl --user -u tabanvil.service -f
```

运行 `./bin/tabanvil service uninstall` 可停止并移除服务，项目、工作台配置和已保存连接会保留。

连入公司网络后，在浏览器打开 `http://开发机IP:8765` 或 `http://开发机主机名:8765`。首次设置链接仅在开发机本地使用。内网 HTTP 使用明文连接。HTTPS 直连可在初始化时指定 `--origin https://dev.example:8765 --cert /path/to/fullchain.pem --key /path/to/privkey.pem`；已有 HTTPS 网关时指定 `--host 127.0.0.1 --port 8765 --origin https://dev.example`，并让网关保留 Host、Origin 和 WebSocket 升级。首次初始化后可用 `serve` 的对应参数临时覆盖访问地址。

### 在 IDE 中工作

在活动栏打开 tabanvil，查看最近工作空间、Git 分支及待提交文件数。点击最近项目，或浏览开发机上的其他目录并直接打开。重启工作台后默认进入最近打开的项目。项目列表先显示，Git 状态随后更新。从目录树进入项目后直接编辑原文件，使用源代码管理视图暂存和提交；其他语言可安装兼容扩展。书签登录后回到原项目。添加工作区也可运行 `bin/tabanvil add /path/to/repo`。

在数据库视图添加 MySQL 或 Redis，设置地址、账号、默认库及可选 TLS。连接测试失败时，可以直接修改填错的字段再试。MySQL 查询编辑器提供执行命令，结果在编辑区显示。打开项目内已有的 .sql 文件，在编辑器选择连接和库后即可执行；工作区会记住这个文件的目标。执行命令优先使用选中的 SQL；没有选区时，只执行并选中光标所在的语句。执行前确认环境、主机和当前数据库。每个 SQL 文档使用独立的 MySQL 会话。状态栏显示事务和自动提交状态，连续执行的语句可以使用同一个事务。关闭文档或空闲 30 分钟会断开连接并回滚未提交事务，连接丢失后需核对执行结果并重新选择连接。Redis 支持按模式逐页查找键，查看类型、TTL 和值。保存的连接可在下次登录后直接使用。

`bin/tabanvil doctor` 检查本地配置、内置组件、Git 身份和工作目录写入权限。

在开发机上运行 `./bin/tabanvil passwd` 可重设工作台密码。按提示输入至少 6 个字符，输入时终端会隐藏密码。脚本可通过 `passwd --password-stdin` 从标准输入传入新密码。重设后所有浏览器都需要重新登录，已保存的数据库连接和项目会保留。

### Linux 安装包升级

运行 `tabanvil --version` 可查看应用提交号和目标平台。使用本地 tar.gz 升级正在运行的 systemd 用户服务，升级前可传入从发布方取得的 SHA-256 校验值。启动器会验证当前实例，切换程序目录，再验证新版登录页。新版启动失败会恢复旧目录并重启，成功时会输出旧版保留路径。

```sh
tabanvil upgrade ./tabanvil-linux-amd64.tar.gz --sha256 "$PACKAGE_SHA256"
```

如果安装目录由 root 管理而服务由其他账号运行，用 `sudo` 执行并加上 `--service-user 服务账号`。从较早的安装包首次升级时，在单独的目录解压新版，使用新目录的 `bin/tabanvil upgrade` 并传入 `--install-dir /opt/tabanvil` 指向旧安装目录。

Linux 上的 `tabanvil doctor` 还会显示可用内存、可用及总 swap，以及当前用户工作台服务的内存占用。

## 数据

Node 工作台使用独立目录：Linux 和 macOS 默认使用 `~/.config/tabanvil-node` 和 `~/.local/share/tabanvil-node`（支持 XDG）；Windows 使用 `%LOCALAPPDATA%\tabanvil-node\config` 和 `data`。可用 `TABANVIL_CONFIG_DIR`、`TABANVIL_DATA_DIR` 指定专用目录。停止服务后备份两个目录，包括 AES-GCM 连接密钥、SQLite 配置以及编辑器状态。源代码在原项目目录单独备份。一个实例供一位开发机用户使用，IDE 拥有该用户的文件权限。

### 备份与恢复

使用运行工作台的账号执行以下命令。为一并保存一致的编辑器状态，先关闭前台进程或停止后台服务。在 Linux 上可以用 `systemctl --user stop tabanvil.service`，备份后再用 `systemctl --user start tabanvil.service` 启动。备份目录应位于配置和数据目录之外，并由本人妥善保存，其中包含连接解密密钥。

```sh
tabanvil backup /path/to/new-backup
tabanvil verify-backup /path/to/new-backup
TABANVIL_CONFIG_DIR=/path/to/empty-config TABANVIL_DATA_DIR=/path/to/empty-data tabanvil restore /path/to/new-backup
```

恢复会验证文件摘要、SQLite 完整性和连接密码。使用空目录恢复后，以同一配置和数据目录启动，使用原工作台密码重新登录。备份保存工作台目录中的普通文件和目录；项目源代码、外部证书、符号链接和系统服务注册信息需要另行管理。

## 源码开发

准备 Git、Node.js 24、npm 和 tar。首次本机构建需要网络。

```sh
npm ci
npm test
npm run package
```

构建过程依据 `upstream/code-server.lock.json` 获取固定版本的源码与校验过的原生组件，应用 `upstream/patches`，编译定制服务并装入 `extension/` 中的工作台扩展。各平台在对应原生系统上打包。生成的可运行目录在 `build/`，可分发的测试压缩包在 `dist/`。tabanvil 代码采用 MIT 许可证，编辑器及第三方组件沿用各自的许可证。
