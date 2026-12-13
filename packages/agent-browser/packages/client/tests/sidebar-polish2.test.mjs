import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/**
 * T009 second-pass assertions: chrome structure, the loading shape, the agent
 * light and the neutral focus ring. Everything here is static — the stylesheet
 * text and the shipped source — so a red always means the wiring drifted, never
 * that a browser disagrees with us.
 */

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
const css = /^const CSS = `([\s\S]*?)^`$/m.exec(source)[1]
const prefixes = ['ab-sidebar', 'ab-agent-browser']

const ruleCache = new Map()

/**
 * Flatten a stylesheet into `selector -> declaration block` pairs with a tiny
 * brace-walk. Comment-blind regexes cannot do this reliably: our own explanatory
 * comments sit between selectors and their braces.
 */
function parseRules(sourceText) {
  if (ruleCache.has(sourceText)) return ruleCache.get(sourceText)
  const rules = new Map()
  let cursor = 0
  let selectorStart = 0
  while (cursor < sourceText.length) {
    const character = sourceText[cursor]
    if (character === '{') {
      const selector = sourceText.slice(selectorStart, cursor).replace(/\/\*[\s\S]*?\*\//g, '').trim()
      let depth = 1
      let bodyStart = cursor + 1
      cursor += 1
      while (cursor < sourceText.length && depth > 0) {
        if (sourceText[cursor] === '{') depth += 1
        else if (sourceText[cursor] === '}') depth -= 1
        cursor += 1
      }
      // Nested blocks (@media wrappers) register their inner rules, not themselves.
      const body = sourceText.slice(bodyStart, cursor - 1)
      if (body.includes('{')) rules.set(selector, '')
      else rules.set(selector, body)
      selectorStart = cursor
      continue
    }
    if (character === '}') selectorStart = cursor + 1
    cursor += 1
  }
  ruleCache.set(sourceText, rules)
  return rules
}

function ruleBody(selectorText, sourceText = css) {
  for (const [selector, body] of parseRules(sourceText)) {
    if (selector.split(',').map(entry => entry.trim()).includes(selectorText)) return body
  }
  return null
}

function declarations(selectorText, sourceText = css) {
  // Exact-selector lookup: a shared `.a,\n.b { }` block answers under either name,
  // so pass the segment you mean when a prefix pair shares a declaration block.
  const body = ruleBody(selectorText, sourceText)
  assert.ok(body !== null, `CSS rule for ${selectorText} must exist`)
  return body
}

/**
 * The stylesheet's presentation blocks interleave (the token layer grew one rule
 * at a time), so "segment" here means *everything from the sidebar root down*,
 * which contains both vocabularies; a prefix-specific selector is unambiguous on
 * its own, so segment-scoping is only used for the transition census.
 */
function sidebarSegment() {
  const start = css.indexOf('.ab-sidebar-root {')
  const end = css.indexOf('@keyframes ab-fade-in')
  assert.ok(start > 0 && end > start, 'the sidebar CSS segment must exist before the keyframes')
  return css.slice(start, end)
}

test('A1 motion is really wired: the sidebar segment carries at least eight transitions', () => {
  const sidebar = sidebarSegment()
  const count = (sidebar.match(/transition:[^;]*var\(--ab-motion\)/gu) ?? []).length
  assert.ok(count >= 8, `expected >= 8 wired transitions in the sidebar segment, found ${count}`)
  assert.match(declarations('.ab-sidebar-control'), /transition:[^;]*background-color/u)
  assert.match(declarations('.ab-sidebar-status'), /transition:[^;]*background-color/u)
  assert.match(declarations('.ab-agent-browser-control'), /transition:[^;]*background-color/u)
  assert.match(declarations('.ab-agent-browser-status'), /transition:[^;]*background-color/u)
})

test('A2 focus is neutral: no inset ring anywhere still paints the business colour', () => {
  assert.match(css, /box-shadow: inset 0 0 0 1\.5px var\(--dsw-alias-border-l4\)/u)
  for (const line of css.split('\n')) {
    if (line.includes('box-shadow: inset')) {
      assert.doesNotMatch(line, /--ab-business|--dsw-alias-state-business-primary/u, line.trim())
    }
  }
})

test('B1 the sidebar toolbar is a fixed 32px bar and its controls may shrink into it', () => {
  assert.match(declarations('.ab-sidebar-toolbar'), /height:\s*32px/u)
  assert.doesNotMatch(declarations('.ab-sidebar-toolbar'), /min-height/u)
  assert.match(declarations('.ab-sidebar-button'), /height:\s*24px/u)
  assert.match(declarations('.ab-agent-browser-button'), /min-width: clamp\(24px, 3\.2cqw, 28px\)/u)
  for (const prefix of prefixes) {
    assert.match(declarations(`.${prefix}-button`), /min-height:\s*0;/u)
    assert.match(declarations(`.${prefix}-control`), /min-height:\s*0;/u)
  }
})

test('B2 the navigation cluster lives in a 9999px capsule and a 1x16 hairline follows it', () => {
  for (const prefix of prefixes) {
    const group = declarations(`.${prefix}-group`)
    assert.match(group, /border-radius:\s*9999px/u)
    assert.match(group, /padding:\s*2px/u)
    assert.match(group, /color-mix\(in srgb, var\(--dsw-alias-bg-layer-2/u)
    assert.match(group, /border:\s*0\.5px solid var\(--dsw-alias-border-l2\)/u)
    assert.match(group, /min-height:\s*0;/u)
    const divider = declarations(`.${prefix}-divider`)
    assert.match(divider, /width:\s*1px/u)
    assert.match(divider, /height:\s*(16px|clamp\()/u)
    assert.match(divider, /background:\s*var\(--dsw-alias-border-l2\)/u)
  }
  assert.match(source, /className: classes\.group, role: 'group'/u)
  assert.match(source, /className: classes\.divider, 'aria-hidden': true/u)
})

test('B3 the address rests centred with a fading tail and turns left-aligned on focus', () => {
  for (const prefix of prefixes) {
    const address = declarations(`.${prefix}-address`)
    assert.match(address, /text-align:\s*center/u)
    assert.match(address, /mask-image: linear-gradient\(to right, black calc\(100% - 16px\), transparent\)/u)
    assert.match(address, /-webkit-mask-image: linear-gradient\(to right, black calc\(100% - 16px\), transparent\)/u)
    assert.match(declarations(`.${prefix}-address:focus`), /text-align:\s*left/u)
    assert.match(declarations(`.${prefix}-address:focus`), /mask-image: none/u)
  }
})

test('B4 icons drop to a fixed 12px and forward is a mirrored back, not a second glyph', () => {
  for (const root of ['.ab-sidebar-root', '.ab-agent-browser-window']) {
    assert.match(declarations(root), /--ab-icon-size:\s*12px/u)
  }
  const stage = /if \(name === 'forward'\) return h\('svg', \{ \.\.\.common, style: \{ transform: 'scaleX\(-1\)' \} \}, h\('path', \{ d: 'M10 3L5 8l5 5' \}\)\)/u
  assert.match(source, stage)
  assert.doesNotMatch(source, /'M6 3l5 5-5 5'/u)
  assert.match(source, /strokeWidth: 1\.25/u)
  assert.doesNotMatch(source, /strokeWidth: 1\.5/u)
})

test('B5 the site glyph is a slider, silent at rest and revealed by hover or focus', () => {
  for (const prefix of prefixes) {
    const site = declarations(`.${prefix}-site`)
    assert.match(site, /opacity:\s*0/u)
    assert.match(site, /width:\s*24px/u)
    assert.match(css, new RegExp(`\\.${prefix}-form:hover \\.${prefix}-site,\\n\\.${prefix}-form\\[data-ab-focused='true'\\] \\.${prefix}-site \\{ opacity: 1; \\}`, 'u'))
  }
  assert.match(source, /if \(name === 'site'\) return h\('svg', common,/u)
  assert.match(source, /className: classes\.site, 'aria-hidden': true \}, icon\('site'\)/u)
  assert.doesNotMatch(source, /if \(name === 'lock'\)|securityState/u)
})

test('B6 disabled drops both channels: opacity 0.40 and the tertiary text step', () => {
  for (const prefix of prefixes) {
    const disabled = declarations(`.${prefix}-button:disabled`)
    assert.match(disabled, /opacity:\s*0\.40/u)
    assert.match(disabled, /color: var\(--dsw-alias-label-tertiary/u)
    assert.match(declarations(`.${prefix}-button:disabled:hover`), /color: var\(--dsw-alias-label-tertiary/u)
  }
})

test('C1 loading grows a 2px breathing bar on the toolbar edge, not a second text pill', () => {
  assert.match(css, /@keyframes ab-pulse \{\n\s*0%, 100% \{ opacity: 1; \}\n\s*50% \{ opacity: 0\.45; \}\n\}/u)
  for (const prefix of prefixes) {
    const fill = declarations(`.${prefix}-progress-fill`)
    assert.match(fill, /animation:\s*ab-pulse 2s cubic-bezier\(0\.4, 0, 0\.6, 1\) infinite/u)
    assert.match(fill, /background: color-mix\(in srgb, var\(--ab-business\) 45%, transparent\)/u)
    const track = declarations(`.${prefix}-progress`)
    assert.match(track, /height:\s*2px/u)
    assert.match(track, /position:\s*absolute/u)
    assert.match(track, /pointer-events: none/u)
  }
  assert.match(source, /loading \? h\('div', \{ className: classes\.progress, 'aria-hidden': true \}/u)
})

test('C2 the reload control is disabled + aria-busy while a navigation is in flight (no fake stop)', () => {
  const start = source.indexOf('function renderStageElements')
  const body = source.slice(start, source.indexOf('\n}\n', start))
  assert.match(body, /const loading = status\.kind === 'connecting'/u)
  // Honest affordance: it stays a reload button, disabled + busy while loading —
  // never swapped to a "stop" that the Host cannot honour (no abort verb yet).
  assert.match(body, /button\('reload', t\('reload'\), \(\) => runtime\.reload\(\), loading,/u)
  assert.match(body, /'aria-busy': 'true'/u)
  assert.doesNotMatch(body, /loading \? 'stop' : 'reload'/u)
})

test('C3 the agent light colours the toolbar and halos the control chip, and only for the agent', () => {
  for (const prefix of prefixes) {
    assert.match(css, new RegExp(`\\.${prefix}-toolbar\\[data-ab-active='true'\\] \\.${prefix}-button \\{ color: var\\(--ab-business\\); \\}`, 'u'))
    assert.match(css, new RegExp(`\\.${prefix}-control\\[data-ab-active='true'\\],[\\s\\S]{0,80}\\{\\n  text-shadow: 0 0 4px color-mix\\(in srgb, var\\(--ab-business\\) 45%, transparent\\);`, 'u'))
  }
  assert.match(source, /const agentActivity = control === 'agent' && loading/u)
  assert.match(source, /'data-ab-active': agentActivity \? 'true' : undefined/u)
})

test('C4 the copy tells the human what to do, in both locales', () => {
  assert.match(source, /approval: 'Needs your input',/u)
  assert.match(source, /youHaveControl: 'You have control · tap “Hand back” to resume',/u)
  assert.match(source, /resumeAgent: 'Hand back',/u)
  assert.match(source, /approval: '需要你的输入',/u)
  assert.match(source, /youHaveControl: '已由你控制 · 点「交还控制」恢复',/u)
  assert.match(source, /resumeAgent: '交还控制',/u)
  assert.match(source, /navigation: 'Navigation',/u)
  assert.match(source, /navigation: '导航',/u)
})

test('hygiene: no new bare hex, and the accessibility gates still cover the new shapes', () => {
  const bare = []
  for (const line of css.split('\n')) {
    const withoutFallbacks = line.replace(/var\([^()]*\)/gu, 'var()')
    if (/#(?:[0-9a-fA-F]{3,8})\b/u.test(withoutFallbacks)) bare.push(line.trim())
  }
  assert.deepEqual(bare, [], 'hex literals may only live inside var() fallbacks')
  const motionGate = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/u.exec(css)
  assert.ok(motionGate)
  assert.match(motionGate[1], /\.ab-sidebar-root \*/u)
  const contrastGate = /@media \(forced-colors: active\) \{([\s\S]*?)\n\}\n/u.exec(css)
  assert.ok(contrastGate)
  assert.match(contrastGate[1], /\.ab-sidebar-progress-fill,[\s\S]*?\{ background: Highlight; \}/u)
  assert.match(contrastGate[1], /\.ab-sidebar-divider,[\s\S]*?\{ background: CanvasText; \}/u)
})
