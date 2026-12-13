# Installer P1 Verification

## Scope

本目录实现 macOS 用户级 Chromium native messaging manifest 的生成、安装、卸载和状态检查。除根 `package.json` 用于把 installer 纳入 workspace/根验证脚本外，未修改 `installer/` 之外的文件。

### Delivered files

- `manifest.template.json` — native messaging manifest 模板，扩展 ID 使用 `<DSH_EXTENSION_ID>` 占位符。
- `lib.mjs` — 路径矩阵、模板渲染、生产 host 准入、原子写入、备份、回滚、锁、符号链接拒绝、卸载所有权校验和只读检查。
- `native-messaging.mjs` — `render` / `install` / `uninstall` / `status` CLI。
- `test/native-messaging.test.mjs` — 单元测试和 CLI 集成测试。
- `package.json` — 目录内 `check` / `test` 命令。
- 根 `package.json` — 新增 `installer` workspace，并让根 `test` / `check` 覆盖 installer。

## Review closure

| Review item | Resolution | Evidence |
|---|---|---|
| CR-P0-04 任意可执行文件可被注册 | 生产安装必须提供 release manifest；校验精确 host 路径、SHA-256、codesign Team ID 和 notarization | `production install fails closed without a release manifest and writes nothing`；`production install rejects SHA-256 mismatch before invoking signature tools`；`production admission requires matching Team ID and notarization` |
| CR-P0-04 测试 host 绕过 | 仅显式 `--allow-unsigned-test-host` 可绕过，且结果带永久警告语义 | 所有 shell-host 测试显式传该开关；CLI 无开关生产安装返回 2 |
| CR-P1-06 卸载误删外来 manifest | 卸载必须提供扩展 ID；校验 `name`、`description`、`type`、`path`、`allowed_origins` 与预期完全一致；不匹配拒绝且不备份、不删除 | `uninstall refuses foreign, wrong-ID, and wrong-path manifests without deleting them`；CLI 外来 manifest 测试 |
| CR-P1-07 根验证跳过 installer | 根 workspace 和根 `test` / `check` 均包含 `dsh-browser-installer` | `root workspace and root verification scripts include installer` |

## Requirements matrix

| Requirement | Implementation | Evidence |
|---|---|---|
| macOS Chrome / Edge / Brave / Chromium / Vivaldi / Opera | `BROWSERS` 路径矩阵 | `identity and browser path matrix match the P1 contract` |
| 只写用户级 `NativeMessagingHosts` | 目标固定为 `~/Library/Application Support/<browser>/NativeMessagingHosts/dev.dsh.browserbridge.json` | 路径测试；CLI 测试使用临时 `HOME` |
| 写入前备份 | 旧 manifest 先写入同目录隐藏备份文件，并逐字节校验 | `replacement backs up the exact old manifest before atomic install` |
| 原子替换 | 同目录 `wx` 临时文件 → `fsync` → `rename` → 目录 `fsync` → 回读校验 | 安装测试；无 `.tmp-` 残留断言 |
| 失败回滚 | 替换或校验失败恢复旧字节和旧 mode；首次安装失败则删除新文件 | `post-rename failure restores the previous manifest and keeps the backup` |
| 不自动启用扩展 | CLI 不调用浏览器、扩展管理或系统设置 API | 源码审查；测试只创建 manifest |
| 不改浏览器默认项 | 只操作本产品 manifest、本产品锁和本产品备份 | 卸载测试保留 `other-product.json` |
| 构建时扩展 ID 占位符注入 | 模板中的 `<DSH_EXTENSION_ID>` 在渲染时替换；拒绝非法 ID | `render injects the build-time extension ID placeholder and validates inputs` |
| `--check` | 只读验证目标状态；不匹配返回退出码 1 | `dry-run install and check are read-only`；CLI check 测试 |
| 干跑 | `--dry-run` 只输出计划，不创建目录或文件 | 库和 CLI 两级干跑测试 |
| 卸载 | 先验证所有权，再备份并仅删除本产品 manifest；失败恢复 | 有效卸载测试 + 外来 manifest 拒绝测试 |
| 状态 | 报告存在性、schema、mode、host 可执行性、准入结果、备份数量 | CLI `status --check` 测试 |
| 并发保护 | 同目录 `wx` 锁文件；已有锁则 fail closed | `an existing installer lock fails closed instead of racing` |
| 符号链接保护 | 拒绝目标路径任一级符号链接和非常规文件 | `symlinked manifest paths are refused without touching the target` |

## Browser path matrix

| Browser | Relative directory under `~/Library/Application Support` |
|---|---|
| Chrome | `Google/Chrome` |
| Edge | `Microsoft Edge` |
| Brave | `BraveSoftware/Brave-Browser` |
| Chromium | `Chromium` |
| Vivaldi | `Vivaldi` |
| Opera | `com.operasoftware.Opera` |

每个目录最终写入 `NativeMessagingHosts/dev.dsh.browserbridge.json`。

## Production host admission

生产安装不再接受任意绝对路径。调用方必须提供可信构建清单，例如：

```json
{
  "schemaVersion": 1,
  "teamId": "TEAM123456",
  "hosts": {
    "chrome": {
      "path": "/Applications/DSH Browser Bridge.app/Contents/MacOS/dsh-browser-native-client",
      "sha256": "<64 lowercase hex characters>"
    },
    "edge": {
      "path": "/Applications/DSH Browser Bridge.app/Contents/MacOS/dsh-browser-native-client",
      "sha256": "<64 lowercase hex characters>"
    }
  }
}
```

准入顺序：

1. host 必须是常规文件且可执行。
2. host 路径必须与 release manifest 中对应浏览器的 `path` 完全一致。
3. 流式计算 SHA-256，与 release manifest 固定值比较；不一致时不会调用签名工具。
4. `/usr/bin/codesign --verify --deep --strict --verbose=2` 验证签名。
5. `/usr/bin/codesign -dv --verbose=4` 提取 `TeamIdentifier`，必须与 release manifest 一致。
6. `/usr/bin/spctl --assess --type execute --verbose=4` 必须返回 `source=Notarized Developer ID`。
7. 任一失败均拒绝安装、干跑和检查，不创建 manifest 目录。

`--allow-unsigned-test-host` 是显式开发绕过开关，只用于测试 shell host；结果会带警告，不能与 `--release-manifest` 同时使用。

## Local-only ad-hoc trust

`--local-only-trust`（别名 `--ad-hoc`）是第二条显式、仅限本机测试的准入路径。它不替代生产签名，也不接受任意未签名文件：

1. host 必须是常规文件且可执行。
2. `/usr/bin/codesign --verify --strict --verbose=2` 必须通过。
3. `/usr/bin/codesign -dv --verbose=4` 必须显示 `Signature=adhoc`。
4. `TeamIdentifier` 必须缺失或为 `not set`；任何真实 Team ID 都被拒绝。
5. 成功结果记录 `method: local-only-ad-hoc`、`adHoc: true`、SHA-256 和永久警告。
6. 该模式不能与 `--release-manifest` 或 `--allow-unsigned-test-host` 组合；库层和 CLI 层都 fail closed。

生产默认路径未改变：没有 release manifest 且没有显式测试模式时，安装仍然返回 `USAGE_ERROR` 并不写文件。

## Uninstall ownership rules

卸载必须提供与安装时相同的扩展 ID；多浏览器使用 `--extension-ids-file`。host 路径来自 `--host-path`、release manifest 或默认发布路径。卸载前逐项验证：

- `name == dev.dsh.browserbridge`
- `description == DSH Browser Bridge native messaging client`
- `type == stdio`
- `path` 与预期发布路径一致
- `allowed_origins` 恰好为 `chrome-extension://<expected-id>/`

外来、损坏、扩展 ID 不匹配或 host 路径不匹配的 manifest 返回 `FOREIGN_MANIFEST`，不会备份或删除。获取锁后再次校验，避免检查与删除之间被替换。

## Safety behavior

1. 生产安装前完成签名、Team ID、公证和发布哈希准入；干跑与 `--check` 同样执行准入。
2. 旧 manifest 备份命名为 `.dev.dsh.browserbridge.json.bak-<timestamp>-<uuid>`，备份 mode 为 `0600`。
3. 新 manifest mode 为 `0600`；已存在且内容/mode 完全一致时返回 `unchanged`，不重复备份。
4. 临时文件、备份、锁和 manifest 都位于同一用户级 `NativeMessagingHosts` 目录；不写系统级目录。
5. 回滚会重新读取并逐字节校验旧状态；回滚失败时保留备份路径并返回 `*_ROLLBACK_FAILED`。
6. 不自动清理备份，避免误删唯一恢复点。
7. `status` 默认只读；`status --check` 在缺失、非法、mode 非 `0600`、host 不可执行、准入失败或 ID/path 不匹配时返回 1。

## Prior-art review

依据项目架构文档 §2.3 的既有许可审查：

- [MDN WebExtensions native messaging example](https://github.com/mdn/webextensions-examples/tree/main/native-messaging) — MPL-2.0；只参考标准 manifest 字段，不复制示例代码。
- [Playwright Extension](https://github.com/microsoft/playwright/tree/main/packages/extension) — Apache-2.0；只参考浏览器扩展的隔离思路，不依赖其运行时。
- [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) — Apache-2.0；只参考工具边界和错误分类，不引入 CDP 依赖。

决策：**reimplement**。现有材料不提供本任务要求的“用户级路径白名单 + 签名/公证/哈希准入 + 写前备份 + 原子替换 + 失败回滚 + 卸载所有权 + 干跑/检查”完整安装器，因此未复制或许可污染第三方源码。

架构依据：`DSH_EXTENSION_ARCHITECTURE.md §5、§17–19`（证据链在本仓库之外维护，见根 README 的 Method & provenance）。
复审依据：`DSH_EXTENSION_IMPLEMENTATION_REVIEW.md CR-P0-04、CR-P1-06、CR-P1-07`（证据链在本仓库之外维护，见根 README 的 Method & provenance）。

## Usage

```bash
# 生成单浏览器 manifest（只输出到 stdout）
node installer/native-messaging.mjs render \
  --browser chrome \
  --extension-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa

# 生产干跑：必须提供 release manifest
node installer/native-messaging.mjs install \
  --browser chrome \
  --extension-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  --release-manifest release.json \
  --dry-run

# 生产安装并检查
node installer/native-messaging.mjs install \
  --browser chrome \
  --extension-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  --release-manifest release.json
node installer/native-messaging.mjs status \
  --browser chrome \
  --extension-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  --release-manifest release.json \
  --check

# 多浏览器：extension-ids.json 形如 {"chrome":"...","edge":"...",...}
node installer/native-messaging.mjs install \
  --browser all \
  --extension-ids-file extension-ids.json \
  --release-manifest release.json

# 卸载：必须证明 manifest 所有权（保留备份）
node installer/native-messaging.mjs uninstall \
  --browser chrome \
  --extension-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  --release-manifest release.json
```

测试 shell host 时才使用：

```bash
node installer/native-messaging.mjs install \
  --browser chrome \
  --extension-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  --host-path /absolute/path/to/test-host \
  --allow-unsigned-test-host
```

本机 ad-hoc 测试身份使用更严格的 local-only trust（先对临时二进制执行 `codesign --force --sign -`）：

```bash
node installer/native-messaging.mjs install \
  --browser chrome \
  --extension-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  --host-path /absolute/path/to/dsh-browser-native-client \
  --local-only-trust
```

## Fresh verification

Commands run from the repository root:

```bash
npm --prefix installer run check
npm --prefix installer test
npm run check
npm test
```

Installer-only fresh results:

```text
> dsh-browser-installer@0.1.0 check
> node --check lib.mjs && node --check native-messaging.mjs

> dsh-browser-installer@0.1.0 test
> node --test test/native-messaging.test.mjs

ℹ tests 24
ℹ suites 0
ℹ pass 24
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

Root verification status at the time of this report:

- `npm run check` 已通过 bundle、contracts、provider、installer 四层，exit 0。
- `npm test` 全绿：bundle 4/4、contracts 74/74、provider 14/14、installer 24/24，合计 116/116，exit 0。

## Not verified in this task

- 未启动真实浏览器、未加载扩展、未建立 native messaging 连接。
- 未启用扩展，未修改任何浏览器默认项或真实 profile。
- 未使用真实 DSH 签名/公证 host 跑生产准入；测试用 shell host、真实 SHA-256 和可注入的 codesign/spctl 结果验证了成功与失败路径。
- Brave、Chromium、Vivaldi、Opera 的路径按各自 macOS profile 目录约定实现；本机未安装这四个浏览器，因此未做真实浏览器读取验收。Chrome 和 Edge 的用户级目录在本机存在，但测试仍使用隔离临时 `HOME`，没有触碰真实 profile。

## Task-16 release-chain update

- Corrected the production native messaging path from the daemon `dsh-browser-host` to the Chromium-launched stdio client `dsh-browser-native-client` in `lib.mjs` and `manifest.template.json`.
- Added the release orchestrator under `release/`; its preflight verifies this path and refuses to plan a release if it points back to the daemon.
- Fresh installer regression after the path correction: `npm --prefix installer test` → 24/24 pass, exit 0.
- Real Developer ID signing/notarization remains blocked on owner credentials; the release toolchain reports `BLOCKED` instead of fabricating a PASS (see `docs/release/README.md`).
