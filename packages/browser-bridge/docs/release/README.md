# Browser Bridge 正式发布工具链

这个目录把 R-03 / T-NH-03 从“没有发布脚本”变成可机械复跑的发布链。它不伪造公证：没有 Developer ID 私钥身份和 notarytool 凭据时，结果明确是 `BLOCKED`，不会生成 `PASS`，也不会写 `release/dist`。

## 当前状态

> 2026-12-04 用户决策：本机自用，不要求 Developer ID/notarization。正式发布链保留给未来分发；当前生产路径采用 `local-only ad-hoc`，不购买证书、不伪造公证。

- 正式扩展身份已建立：
  - Extension ID：`ogmkamjhdkpcfdhjceffhflfkmepcmce`
  - 公钥 SHA-256：`e6ca0c973af25379245575b5ac4f2c24eb0b3f226481d3a8fdc2d6508dbc3dbb`
  - 私钥：macOS Keychain，`dev.dsh.browserbridge.extension-key` / `release-identity`
- `identity check`：PASS。
- `--check` / `--dry-run`：完整执行，当前只阻塞在：
  - `DEVELOPER_ID_IDENTITY_MISSING`
  - `NOTARY_CREDENTIALS_MISSING`
- 本机没有可用的 DSH Developer ID Application 签名身份；钥匙串里那张 OpenAI 的 Developer ID 证书没有对应可用私钥身份，且不属于本项目，不能拿来签。
- 本机 `notarytool history` 返回 `Must provide credentials`（exit 64）。

## 一键命令

从 `dsh-browser-extension/` 根目录运行：

```bash
# 只读预检
node release/release.mjs --check --json

# 只读完整计划；不联系 Apple、不写发布产物
node release/release.mjs --dry-run --json

# 配置好 Apple 凭据后真实发布
node release/release.mjs --execute --confirm-release --json

# 对已发布产物做独立复核
node release/release.mjs verify --json

# 安装计划 / 已安装状态检查
node release/release.mjs install --dry-run --json
node release/release.mjs install --check --json

# 真实安装（会写 /Applications 和用户级 NativeMessagingHosts，不碰 DSH profile）
node release/release.mjs install --confirm-install --json
```

退出码：`0=PASS`，`1=FAIL`，`2=用法错误`，`3=BLOCKED`。`BLOCKED` 不是“未验证成功”，而是明确告诉你还缺什么。

## 发布链做了什么

1. 用 `cargo build --release --locked` 构建 `dsh-browser-native-client` 和 `dsh-browser-host`，构建目录落在 `release/.work/`。
2. 组装 `DSH Browser Bridge.app`。
3. 从里到外签名：native client → daemon → app bundle，启用 hardened runtime 和 timestamp。
4. 验证 Developer ID 签名与 Team ID。
5. 把 app 打成 zip，交给 `notarytool submit --wait`；只有 `Accepted` 才继续。
6. `stapler staple` 把公证票据钉进 app，再 `stapler validate`。
7. 用 `spctl --assess --type execute` 确认 native client 是 `Notarized Developer ID`。
8. 把正式扩展公钥注入暂存 MV3 manifest，打包 extension zip。
9. 为六个 Chromium 浏览器生成 native messaging manifest，`allowed_origins` 固定为正式 Extension ID。
10. 生成 `release-manifest.json`，固定 native client 的生产路径、SHA-256 和 Team ID。
11. 生成 `release-audit.json` 与 `SHA256SUMS`，记录源码哈希、产物哈希、签名身份、公证提交 ID 和实际执行命令。
12. 在暂存目录完整复核后，才替换 `release/dist`；旧目录保留为 `release/dist.bak-*`。

## 产物布局

真实发布成功后，`release/dist/` 包含：

```text
DSH Browser Bridge.app/
DSH Browser Bridge.app.zip
dsh-browser-extension-0.1.0.zip
release-manifest.json
release-audit.json
extension-ids.json
SHA256SUMS
native-manifests/
  chrome/dev.dsh.browserbridge.json
  edge/dev.dsh.browserbridge.json
  brave/dev.dsh.browserbridge.json
  chromium/dev.dsh.browserbridge.json
  vivaldi/dev.dsh.browserbridge.json
  opera/dev.dsh.browserbridge.json
```

## 关键安全性质

- 私钥不写仓库、不打印、不进 argv；只在 Keychain 中读取。
- `--check` 和 `--dry-run` 不写发布产物。
- 真实发布必须显式 `--confirm-release`；真实安装必须显式 `--confirm-install`。
- 发布目录和已安装 app 都采用“先暂存验证、再替换、旧版留备份”的方式。
- native messaging 固定指向 `dsh-browser-native-client`，不是 daemon `dsh-browser-host`。Chromium 直接启动 manifest 里的路径，因此这一步必须是 stdio 客户端。
- 安装器不修改 DSH profile，不启用 provider，也不改浏览器默认项。

## 相关文档

- `Apple 凭据最小获取路径`（证据链在本仓库之外维护，见根 README 的 Method & provenance）
- `验收与复跑命令`（证据链在本仓库之外维护，见根 README 的 Method & provenance）
