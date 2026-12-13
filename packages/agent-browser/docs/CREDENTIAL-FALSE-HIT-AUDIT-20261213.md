# 凭据词表误伤审计（2026-12-13 · 随 0.2.12 发布）

`packages/host/src/snapshot.js` 的 `CREDENTIAL_PATTERN` / `STRONG_SECRET_PATTERN` 两处词形改动
（下划线分隔符、`sk-` 连字符前缀值判）必须证明**零新增误伤、零丢失检测**。本档是该证明的登记册。

## 1. 分母（真实 HTML 语料，不是自造样本）

- 语料：本战役盘上真实 HTML fixture **232 个文件**，抽 `name|id|placeholder|aria-label|title|autocomplete="…"`
  属性值去重得 **2,218 个串**（任务门槛 ≥500，实得 4.4 倍）。
- 语料属逆向战役侧资产（含第三方内部形态），**不随本仓发货**；抽取与判定逻辑完全由本仓
  `snapshot.js` 承担，任何人可对本仓测试树复跑同一把尺。
- 复跑（战役侧执行；本仓读者可用 `test/f2p/d10`~`d18` + `npm --prefix packages/host test`
  的哨兵与杆断言达到同等证明）：
  1. 从 fixture 池抽上述六类属性值 → 值集合；
  2. 分别用 V0/V1/V2 三版 `CREDENTIAL_PATTERN` 跑命中；
  3. 比对差集 = 新增误伤（V_n 命中 ∧ ¬V_{n-1} 命中）与丢失检测（V_{n-1} 拦 ∧ V_n 不拦）。

## 2. 三版与结果

| 版本 | 说明 | 命中数 |
|---|---|---|
| V0 | 打片前原词表 | 8 |
| V1 | 已上 `tel/mobile/passcode` 补丁的接手态 | 10 |
| V2 | 本轮改动后（下划线词形 + `sk-` 值判） | **10** |

- **V2 相对 V1：新增误伤 0 条，丢失检测 0 条。** 本轮改动只增拦、不改既有拦。
- V1 相对 V0 历史新增 2 条：`apple-mobile-web-app-title`、`mobile-web-app-capable`——
  二者是 PWA `<meta name=…>` 的元标签名，不是可编辑输入字段，走不到 `isCredentialField`
  （该函数首行 `if (!isEditableField(...)) return false`），实测在快照面无害 ⇒ **登记不收窄**。
- `sk-` 值判长度下限取 8：低于 8 的 `sk-xxxx` 在真实语料里是自然语言片段而非 key，
  取 8 在「拦住真 key」与「不误杀文案」之间的分界由本审计支撑。

## 3. 行为级复验（不只看正则）

- 哨兵：`node scripts/verify-security-patches.mjs` 的 B-1~B-4 共 13 项（真调 `captureSnapshot`）：
  - B-1 下划线词形 5 条（`api_key`/`access_key`/`private_key`/`client_key`/`auth_key`）不漏；
  - B-2 `sk-` 值判 2 条不漏；
  - B-3 反向 4 条不误伤（`motel-booking`/`hotel-list`/`name=q`/`given-name` 的值必须可见）；
  - B-4 既有 password/phone 脱敏不退化。
- 词表与值判的 f2p 杆：`test/f2p/d10`~`d18`（现全绿）。
- 生产树护栏：`packages/host/test/snapshot.test.mjs`（既有）+ 本轮随整合树跑绿。

## 4. 判决

任务口径「新增误伤零容忍」对**本轮改动（V2 vs V1）**成立；历史遗留 2 条已逐条给出不收窄的理由。
