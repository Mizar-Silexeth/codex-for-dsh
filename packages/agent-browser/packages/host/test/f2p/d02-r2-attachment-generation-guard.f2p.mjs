#!/usr/bin/env node
/**
 * R1/R2 双杆（f2p 语义；样本前提 + DSH 守卫两侧都要绿才算过）
 *
 * 跑法：node --test test/f2p/<本件>（样本前提需 DSH_SAMPLE_DIR，缺席即 skip 并打印原因）
 *   R1  live 截图不得静默降级        ← 对齐目标 `No live screencast frame`
 *   R2  附着身份必须在异步 hop 后重验 ← 对齐目标 assertAttachmentCurrent 9 处 / beforeDispatch 6 处
 *   R3  raw CDP 参数形状必须二次拒绝  ← 对齐目标 闸门 T6（7 个 case，列级直证）
 *
 * 纪律：对 DSH 生产件只做 **只读 import**（`dsh-agent-browser/packages/host/src/*.js`）；
 * 不启动浏览器、不联网、不写生产目录。CdpPipeClient 用内存假流构造，可离线判定。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';

const DSH = new URL('../../src/', import.meta.url);
const SAMPLE_SERVICE = process.env.DSH_SAMPLE_DIR ? new URL('file://' + process.env.DSH_SAMPLE_DIR.replace(/\/+$/, '') + '/browser-service.mjs') : null;

// ── 只读 import DSH 生产件（不执行任何靶代码）───────────────────────────
const { CdpPipeClient, CDP_METHOD_ALLOWLIST } = await import(new URL('cdp-pipe.js', DSH).href);
const { ERROR_CODES } = await import(new URL('errors.js', DSH).href);

const dshService = fs.readFileSync(new URL('service.js', DSH), 'utf8');
const dshSnapshot = fs.readFileSync(new URL('snapshot.js', DSH), 'utf8');
function readSample(t) {
  if (!SAMPLE_SERVICE) { t.skip('DSH_SAMPLE_DIR 未设置 ⇒ 样本前提不可核（诚实 skip，不假绿）'); return null }
  if (!fs.existsSync(SAMPLE_SERVICE)) { t.skip(`DSH_SAMPLE_DIR 指向的样本缺席：${SAMPLE_SERVICE.pathname}（诚实 skip，不假绿）`); return null }
  return fs.readFileSync(SAMPLE_SERVICE, 'utf8')
}

/** 构造一个离线可用的 CdpPipeClient：写端只记录，不真发。
 *  构造子要求 input/output 都是 EventEmitter 形态（output.on / input.on），写用 input.write。 */
function fakePipe(opts = {}) {
  const written = [];
  const output = new EventEmitter();
  const input = Object.assign(new EventEmitter(), {
    write(payload, cb) { written.push(payload); cb?.(); },
  });
  const client = new CdpPipeClient({ input, output, onEvent() {}, timeoutMs: 50, ...opts });
  return { client, written };
}

// ══════════════════════ R1 · live 截图不得静默降级 ══════════════════════
// 对齐目标 列级直证：livePreview 请求下拿不到实时帧 ⇒ **抛错**，不回退静态截图。

test('R2 样本前提＋DSH 守卫：异步 hop 后必须重验附着身份', async (t) => {
  const sampleText = readSample(t)
  if (sampleText === null) return
  const codexSites = (sampleText.match(/assertAttachmentCurrent/g) || []).length; // 只数标识，不引原句
  assert.ok(codexSites >= 9, `前提失效：样本里 assertAttachmentCurrent 只数到 ${codexSites}`);

  const dshHasGuard = /assertAttachmentCurrent|attachmentGeneration|tabAttachmentPromises/.test(
    `${dshService}\n${fs.readFileSync(new URL('cdp-pipe.js', DSH), 'utf8')}`);
  assert.equal(dshHasGuard, true,
    'DSH 在 send() 里只校验 closed/aborted/allowlist，不校验「这一帧还附着在同一个 tab debugger 上」；'
    + 'tab 在 await 期间被 detach 后，命令仍会打到已换身份的 session 上（对齐目标 用 guardCurrentTabAttachment 闭包比 promise 身份拦住）');

  // 可执行面：方法在 allowlist 内、session 已失效，DSH 现在**不抛**——直接超时
  const { client } = fakePipe();
  await assert.rejects(
    () => client.send('Page.getFrameTree', {}),
    (e) => e?.code === ERROR_CODES.CDP_ERROR,
  );
});
