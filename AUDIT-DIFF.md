# AUDIT-DIFF — 文档 ↔ 代码逐值对账

> 本文件每一行由 `scripts/audit-diff.mjs` **机械解析** README 与代码真值后输出，无人工抄写数值。
> 判定只有两种：`HIT`（文档与代码一致）/ `MISS`（不一致）。**存在 MISS 即视为发布阻断。**

**对账项 41：HIT 41 / MISS 0。**

测试计数取自 `AUDIT-EVIDENCE/measured-test-counts.json`（commit `4464167`，2026-12-14T15:32:39.667Z 实测）：**tests 723 / pass 722 / fail 0 / skipped 1**。

| # | 文档来源 | 文档声称 | 代码真值 | 判定 | 证据 |
|---|---|---|---|---|---|
| 1 | README.md | firewallMode (security-layer claim) = `required` | `required` | **HIT** | README.md:26 vs cordis.patch.yml:17 |
| 2 | README.md | firewallMode (quick-start note) = `required` | `required` | **HIT** | README.md:83 vs cordis.patch.yml:17 |
| 3 | README.md | firewallMode (config table Default cell) = `required` | `required` | **HIT** | README.md:94 vs cordis.patch.yml:17 |
| 4 | (code↔code) | Schema default vs shipped patch | `required` | **HIT** | index.js:30 ↔ cordis.patch.yml:17 |
| 5 | README.md | best-effort escape hatch documented, not defaulted | `best-effort` mentioned | **HIT** | README explains the no-root mode while the shipped default stays `required` |
| 6 | README.md | navigationPolicy = `policy` | `policy` | **HIT** | README config table row navigationPolicy |
| 7 | README.md | approvalLifetime = `session` | `session` | **HIT** | README config table row approvalLifetime |
| 8 | README.md | blockPrivateNetwork = `true` | `true` | **HIT** | README config table row blockPrivateNetwork |
| 9 | README.md | egressProxy = `true` | `true` | **HIT** | README config table row egressProxy |
| 10 | README.md | anchor `#method--provenance` | heading exists | **HIT** | in-page anchors checked against GitHub slug rules |
| 11 | README.md | path `LICENSE` | exists | **HIT** | fs.existsSync(LICENSE) |
| 12 | README.md | path `apps/cli/package.json` | DSH-install path (deliberately not in repo) | **HIT** | README describes it as a path inside a DSH install/checkout |
| 13 | README.md | filename `cordis.patch.yml` | 3 such file(s) in repo | **HIT** | git ls-files | grep -c '/cordis.patch.yml$' |
| 14 | README.md | path `docs/assets/preview-agent-browser.png` | exists | **HIT** | fs.existsSync(docs/assets/preview-agent-browser.png) |
| 15 | README.md | path `docs/assets/preview-browser-bridge.png` | exists | **HIT** | fs.existsSync(docs/assets/preview-browser-bridge.png) |
| 16 | README.md | path `packages/agent-browser/docs/AB7-PORT-20261214.md` | exists | **HIT** | fs.existsSync(packages/agent-browser/docs/AB7-PORT-20261214.md) |
| 17 | README.md | path `packages/agent-browser/docs/CODEX_IAB_PARITY.md` | exists | **HIT** | fs.existsSync(packages/agent-browser/docs/CODEX_IAB_PARITY.md) |
| 18 | README.md | path `packages/agent-browser/docs/ORIGIN-C-20261214.md` | exists | **HIT** | fs.existsSync(packages/agent-browser/docs/ORIGIN-C-20261214.md) |
| 19 | README.md | path `packages/agent-browser/docs/SYNC-ID-20261214.md` | exists | **HIT** | fs.existsSync(packages/agent-browser/docs/SYNC-ID-20261214.md) |
| 20 | README.md | path `packages/agent-browser/docs/firewall-install.md` | exists | **HIT** | fs.existsSync(packages/agent-browser/docs/firewall-install.md) |
| 21 | README.md | path `packages/agent-browser/packages/client/tests/multi-session.e2e.test.mjs` | exists | **HIT** | fs.existsSync(packages/agent-browser/packages/client/tests/multi-session.e2e.test.mjs) |
| 22 | README.md | path `packages/agent-browser/scripts/install-firewall.sh` | exists | **HIT** | fs.existsSync(packages/agent-browser/scripts/install-firewall.sh) |
| 23 | README.md | path `packages/browser-bridge/README.md` | exists | **HIT** | fs.existsSync(packages/browser-bridge/README.md) |
| 24 | README.md | path `packages/computer-use/README.md` | exists | **HIT** | fs.existsSync(packages/computer-use/README.md) |
| 25 | README.md | path `packages/computer-use/THIRD_PARTY_NOTICES.md` | exists | **HIT** | fs.existsSync(packages/computer-use/THIRD_PARTY_NOTICES.md) |
| 26 | README.md | path `packages/computer-use/tests/codex-cua-integration.test.mjs` | exists | **HIT** | fs.existsSync(packages/computer-use/tests/codex-cua-integration.test.mjs) |
| 27 | (code↔code) | version root package.json | `0.2.17` | **HIT** | all five manifests must share one release-train version |
| 28 | (code↔code) | version agent-browser | `0.2.17` | **HIT** | all five manifests must share one release-train version |
| 29 | (code↔code) | version computer-use | `0.2.17` | **HIT** | all five manifests must share one release-train version |
| 30 | (code↔code) | version browser-bridge | `0.2.17` | **HIT** | all five manifests must share one release-train version |
| 31 | (code↔code) | version bridge-bundle | `0.2.17` | **HIT** | all five manifests must share one release-train version |
| 32 | README.md | no stale `0.2.8 runtime` claim | absent | **HIT** | grep "0.2.8 runtime" in both READMEs |
| 33 | README.md | `npm test` total = 723 | `723` | **HIT** | AUDIT-EVIDENCE/AUDIT-EVIDENCE/measured-test-counts.json totals.tests |
| 34 | README.md | agent-browser bundle = 578 | `578` | **HIT** | tools+client+host suite totals |
| 35 | README.md | computer-use bundle = 29 | `29` | **HIT** | computer-use node --test total |
| 36 | README.md | browser-bridge bundles = 116 | `116` | **HIT** | bundle+contracts+provider+installer totals |
| 37 | README.md | Host bundle = 410 | `410` | **HIT** | host node --test total |
| 38 | README.md | client bundle = 109 | `109` | **HIT** | client node --test total |
| 39 | README.md | tools bundle = 59 | `59` | **HIT** | tools node --test total |
| 40 | README.md | both count lines parse to numbers | parsed | **HIT** | README agent-browser test-count line and quick-start `npm test` line must keep this exact shape |
| 41 | (measured) | recorded run has zero failures | 0 failed / 1 skipped | **HIT** | measured at commit 4464167 on 2026-12-14T15:32:39.667Z |

## MISS 明细

无。全部 41 项文档声称与代码真值一致。

## 复现

```bash
# 1. 实测并记录各套件 totals（写入 AUDIT-EVIDENCE/measured-test-counts.json）
node scripts/audit-diff.mjs --measure
# 2. 仅对账（读已记录的实测值，不重跑测试）
node scripts/audit-diff.mjs
# 3. 抽查最关键的两行真值
sed -n '30p' packages/agent-browser/packages/host/index.js    # .default('required')
sed -n '17p' packages/agent-browser/cordis.patch.yml         # firewallMode: required
```
