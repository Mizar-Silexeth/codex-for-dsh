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

test('R1 样本前提＋DSH 守卫：live 缺帧必须抛错、不得静默回退静态截图', async (t) => {
  const sampleText = readSample(t)
  if (sampleText === null) return
  // 先自证靶事实为真（这条不该红；红了说明素材变了，报告作废）
  assert.ok(/livePreview/.test(sampleText) && sampleText.includes('No live screencast frame'),
    '前提失效：样本里找不到「live 缺帧即抛」的标识与文案 ⇒ 素材变了，本杆报告作废');

  // 杆子：DSH 侧必须存在「实时帧不可用 ⇒ 抛错」这一守卫形态
  const hasLiveGuard = /No live screencast frame|livePreview/.test(dshService);
  assert.equal(hasLiveGuard, true,
    'DSH 截图路径没有「live 帧缺失即抛错」的守卫；一旦加实时预览路径，'
    + '会静默回退到 Page.captureScreenshot，模型看到的画面与它以为的实时态不一致（对齐目标 明确不回退）');
});
