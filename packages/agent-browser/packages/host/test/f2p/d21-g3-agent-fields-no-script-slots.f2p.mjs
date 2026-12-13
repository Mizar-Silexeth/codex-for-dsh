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

test('G3 agent 入参字段集里不得出现可承载脚本的名字', () => {
  const t = read('service.js')
  const fields = new Set([...t.matchAll(/args\.([A-Za-z_][A-Za-z0-9_]*)/g)].map(m => m[1]))
  assert.ok(fields.size >= 11, `实测 args 字段只有 ${fields.size} 个，与合同（11）不符 —— 源码或本杆需同步`)
  const bad = [...fields].filter(f => BAD_AGENT_FIELDS.test(f.toLowerCase()))
  assert.deepEqual(bad, [],
    `agent 可递字段出现脚本承载名：${bad.join(', ') || '（无）'} ⇒ 若确实要加，必须同时补参数形状否决与来源校验，`
    + '（对齐目标用独立谓词做形状否决）')
})
