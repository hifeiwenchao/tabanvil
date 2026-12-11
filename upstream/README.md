# 编辑器源码与原生运行时

`code-server.lock.json` 固定了 code-server 提交、Code OSS 子模块提交和各平台运行时压缩包的 SHA-256。常规构建在本机检出固定的 code-server 源码，应用 `patches/workbench.patch` 并重新编译其 TypeScript 服务端。在同一个 HTTP/WebSocket 服务中，tabanvil 会先执行工作台鉴权，再进入编辑器路由。Code OSS 的编译产物、原生模块和 Node 来自同一提交对应的上游平台包。工作台扩展随产品内置。

在项目根目录执行：

```sh
npm ci
npm run build
npm run package
node scripts/smoke-package.mjs
```

构建机需要 Node.js 24、npm、Git、curl 和 tar。CI 在 Linux、macOS 和 Windows 分别构建并解压测试本平台的包。构建结果位于 `dist`，解压后通过 `bin/tabanvil` 或 `bin\tabanvil.cmd` 启动。

## 从源码重建 Code OSS

修改 Code OSS 时，可在目标平台构建完整的原生运行时，再交给相同的 tabanvil 打包流程。下面以 macOS/Linux 的 Bash 环境为例。先按上游该提交的 `.github/workflows/release.yaml` 中对应平台的步骤安装编译工具和系统依赖，包括与上游 `.node-version` 和 `package.json#packageManager` 对应的 Node 和 pnpm，以及 quilt、rsync 和 jq。Windows 的构建工具链和补丁应用步骤请使用该工作流的 Windows job。

```sh
project_dir="$PWD"
git clone --branch v4.150.0 --depth 1 --recurse-submodules \
  https://github.com/coder/code-server.git .cache/code-server-native
cd .cache/code-server-native
test "$(git rev-parse HEAD)" = 1728082c60d40a36e4ded3a6f8e36432f4af3453
test "$(git -C lib/vscode rev-parse HEAD)" = c1c08d4bc39acf595a956a93846b9cd257d466af
quilt push -a
export VERSION=4.150.0
pnpm install --frozen-lockfile
pnpm run build
pnpm run build:vscode
KEEP_MODULES=1 pnpm run release
runtime_dir="$PWD/release"
cd "$project_dir"
npm ci
npm run build
TABANVIL_RUNTIME_DIR="$runtime_dir" npm run package
node scripts/smoke-package.mjs
```

`TABANVIL_RUNTIME_DIR` 必须指向本机受信任、包含内置 Node 和生产依赖的完整原生构建目录。打包器会验证其中的上游提交和 Node 主版本。此入口方便开发者测试编辑器源码改动。常规 CI 使用锁文件校验下载包的完整内容。
