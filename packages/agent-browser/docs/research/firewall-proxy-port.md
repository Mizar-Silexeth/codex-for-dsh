# EgressProxy 固定端口支持

日期：2026-12-09  
状态：Task 4 已实现；Host 集成与 root canary 尚未执行

## 1. 问题与目标

原实现始终调用 `server.listen(0, '127.0.0.1')`，因此每个 Session 的 egress proxy 都使用随机端口。防火墙方案要求每个 slot 预分配固定 `proxyPort`，pf 规则也按该端口生成；若 proxy 忽略配置端口，固定规则无法命中。

本任务只修改 `EgressProxy` 的监听端口选择，不触碰 Host 装配、Chromium helper、生产 profile 或系统防火墙。

## 2. API 合同

```js
const proxy = new EgressProxy({ port: slot.proxyPort, ...existingOptions })
await proxy.start()
```

- `port` 未传：保持原行为，`listen(0, '127.0.0.1')`，由系统分配临时端口。
- `port` 显式传入：原样交给 `net.Server.listen`，只绑定 `127.0.0.1` 上的该端口。
- `proxy.port`：实际监听端口；未监听或监听失败时为 `undefined`。该 getter 原本就存在，本任务未改变其语义。
- `proxy.proxyServer`：保持原合同 `127.0.0.1:<port>`，不带 `http://`；`chromium.js` 的参数校验只接受该形式。
- 显式端口被占用：`start()` 拒绝，错误码为底层 `EADDRINUSE`；不捕获后重试，不回退随机端口。
- 监听失败后：`proxy.listening === false`、`proxy.port === undefined`、`proxy.proxyServer === undefined`。

## 3. 最小实现

`packages/host/src/network-proxy.js`：

- 构造函数保存 `this.requestedPort = options.port ?? 0`。
- `start()` 把 `server.listen(0, ...)` 改为 `server.listen(this.requestedPort, ...)`。
- 保留原有 `error -> handleServerError -> close` 失败关闭路径；没有新增 fallback 分支。

## 4. TDD 证据

### RED

命令：

```bash
node --test --test-name-pattern='EgressProxy (binds the explicit port|rejects an occupied explicit port|keeps ephemeral-port behavior)' packages/host/test/network-proxy.test.mjs
```

实现前结果：`tests 3 / pass 1 / fail 2`。

- 固定端口测试失败：期望 `52392`，实际随机端口 `52393`。
- 占用端口测试失败：`Missing expected rejection`，证明旧实现忽略了显式端口。
- 未传端口的随机端口测试通过，作为 P2P 基线。

### GREEN

同一命令在实现后结果：`tests 3 / pass 3 / fail 0`。

新增测试覆盖：

1. 显式端口成功绑定，`proxy.port` 与 `proxy.proxyServer` 报告真实监听地址，并且真实 TCP 客户端可以连上。
2. 显式端口被占用时 `start()` 以 `EADDRINUSE` 拒绝，且没有在随机端口残留监听。
3. 未传 `port` 时仍使用临时端口；两个同时存活的 proxy 获得不同端口。

### 反向样本

实现后使用独立内联脚本占用一个真实 loopback 端口，再以相同端口启动 `EgressProxy`：

```json
{"occupiedPort":53353,"rejected":true,"listening":false}
```

脚本同时断言 `proxy.port === undefined`，证明失败后没有随机回退监听。

## 5. 验证范围

- Host 语法检查：`npm --prefix packages/host run check`，退出码 0。
- 完整 proxy 测试文件：`node --test packages/host/test/network-proxy.test.mjs`，`tests 18 / pass 18 / fail 0`，包含 3 个真实 Chromium 测试。
- 全量 Host 测试：`npm --prefix packages/host test`，`tests 176 / pass 171 / fail 5`，退出码 1。该次运行的 5 个失败均位于并发任务文件：
  - `test/firewall-host-integration.test.mjs` 4 个失败：required/best-effort firewall 路径尚未通过测试。
  - `test/firewall-slots.test.mjs` 文件级失败：该次运行时 `src/firewall-slots.js` 尚不存在。
- 本任务未运行 root 命令，未安装或重启 Host，未修改生产 profile。

## 6. UNVER

- 真实 pf anchor 是否允许对应 slot 的固定端口：需要 Task 5 / 用户身份 canary，本任务未验证。
- Chromium 全进程树 gid、跨 Session 隔离、UDP/QUIC 阻断：属于防火墙 canary，本任务未验证。
- Host 集成的完整失败关闭路径与 slot 生命周期：属于 Task 6；本任务未修改 `service.js` / `index.js` / `chromium.js`，且全量 Host 测试中相关 4 项在该次运行时仍失败。
- 生产安装与用户可见效果：未安装、未重启、未验证。
