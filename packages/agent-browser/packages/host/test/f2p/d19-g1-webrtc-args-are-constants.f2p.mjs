/**
 * P2P 回归护栏（**不是 F2P 缺陷杆；现在必须 3/3 全绿**）
 * 依据：本战役《注入可达性》审计 §5。
 * 钉的不是"今天没洞"，而是"以后打洞会响"：
 *   G1  webrtc-guard 注入/求值的实参必须是**模块常量标识符**（变量/模板/拼接 = 有人开了新通道）
 *   G2  全仓凡 method ∈ {注入, evaluate, callFunctionOn} 的 cdp.send/callTarget 调用点，
 *       其 source/expression 实参必须是全大写常量名（同一把尺）
 *   G3  agent 可递的入参字段集合里不得出现任何"可承载脚本"的名字（新增即红）
 * 本机红线：只读源码文本，绝不执行 DSH 或样本；改的是解析不是行为。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const HOST = new URL('../../src/', import.meta.url)
const INJECT_METHODS = [
  'Page.addScriptToEvaluateOnNewDocument',
  'Page.addScriptToEvaluateOnLoad',
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
]
const SCRIPT_BEARING_PARAMS = ['source', 'expression', 'functionDeclaration']
const BAD_AGENT_FIELDS = /(^|_)(script|source|expression|functionDeclaration|javascript|code_snippet|snippet|eval)/i

const read = f => fs.readFileSync(new URL(f, HOST), 'utf8')

test('G1 webrtc-guard 的两处执行调用实参必须是模块常量标识符', () => {
  const t = read('webrtc-guard.js')
  const pairs = [
    [/Page\.addScriptToEvaluateOnNewDocument[\s\S]{0,120}?source:\s*([A-Za-z0-9_]+)/],
    [/Runtime\.evaluate[\s\S]{0,160}?expression:\s*([A-Za-z0-9_]+)/],
  ]
  let seen = 0
  for (const [re] of pairs) {
    const m = t.match(re)
    if (!m) continue
    seen += 1
    assert.match(m[1], /^[A-Z0-9_]+$/,
      `webrtc-guard 的执行类调用把 ${m[1]} 当参数：它必须是全大写常量（否则等于新增了一条可传脚本的路）`)
  }
  assert.ok(seen >= 2, `预期至少 2 处执行调用（注入 + evaluate），实得 ${seen} —— 若源码重构请同步本杆`)
})
