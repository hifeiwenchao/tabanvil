# 构建经过 Apple 公证的 Mac 磁盘映像

在目标架构的 Mac 上准备 Xcode 命令行工具，在钥匙串中安装带私钥的 Developer ID Application 证书，并使用 `xcrun notarytool store-credentials` 保存 Apple 公证凭据。以维护者账号运行以下命令，证书名称与配置名按本机实际值填写。

```sh
npm ci
npm run package
export TABANVIL_SIGNING_IDENTITY='Developer ID Application: Example Inc. (TEAMID)'
export TABANVIL_NOTARY_PROFILE='tabanvil-notary'
node scripts/notarize-macos.mjs
```

脚本在临时副本中从内到外签署可加载的 Mach-O、原生 Node 模块、帮助程序和内嵌应用，再创建磁盘映像并提交 Apple 公证。Apple 接受后，脚本装订并验证票据，再执行 Gatekeeper 评估。上述步骤全部成功后，磁盘映像会出现在 `dist/`。

分发验收时，用浏览器将 DMG 下载到另一台 Mac，打开磁盘映像，把其中的 tabanvil 目录复制到固定位置，再运行里面的 `bin/tabanvil`。登录后验证打开项目、编辑、文件搜索和集成终端，以覆盖这些操作按需加载的原生代码。普通 CI 的 tar.gz 用于开发测试。
