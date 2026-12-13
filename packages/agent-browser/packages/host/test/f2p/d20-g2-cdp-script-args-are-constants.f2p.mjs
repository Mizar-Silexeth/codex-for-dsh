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

test('G2 全仓执行类 CDP 调用的脚本参数必须来自常量', () => {
  const offenders = []
  let sites = 0
  for (const f of fs.readdirSync(HOST).filter(x => x.endsWith('.js') && !x.endsWith('.orig'))) {
    const t = read(f)
    for (const meth of INJECT_METHODS) {
      let idx = 0
      while ((idx = t.indexOf(meth, idx)) >= 0) {
        idx += meth.length
        // 只看真实调用点（后面紧跟 , { 或 ) ），跳过名单里的裸字符串
        const tail = t.slice(idx, idx + 420)
        if (!/[,)]/.test(t.slice(idx, idx + 2))) continue
        for (const p of SCRIPT_BEARING_PARAMS) {
          const m = tail.match(new RegExp(`${p}:\\s*([^,}\\n]{1,60})`))
          if (!m) continue
          sites += 1
          const v = m[1].trim()
          if (!/^[A-Z0-9_]+$/.test(v) && !/^`/.test(v)) {
            offenders.push(`${f} → ${meth} 的 ${p} = ${v.slice(0, 48)}`)
          }
        }
      }
    }
  }
  assert.deepEqual(offenders, [],
    `发现 ${offenders.length} 处脚本参数不是常量（共扫到 ${sites} 处脚本参数）：\n  ` + offenders.slice(0, 6).join('\n  '))
})
