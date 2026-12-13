import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/**
 * T008 UI-polish round: static assertions over the CSS constant in index.js.
 * These tests parse the stylesheet text only; nothing is rendered and no
 * runtime behaviour is exercised, so a red here always means the token layer
 * drifted, never that a browser disagrees.
 */

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
const cssMatch = source.match(/^const CSS = `([\s\S]*?)^`$/m)
assert.ok(cssMatch, 'index.js must keep exactly one top-level CSS template literal')
const css = cssMatch[1]

const ruleCache = new Map()

/**
 * Brace-walk the stylesheet into `selector-list -> body` pairs. A regex cannot
 * do this: our explanatory comments and back-to-back rules both sit where a
 * pattern would otherwise look for a selector.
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
      const bodyStart = cursor + 1
      cursor += 1
      while (cursor < sourceText.length && depth > 0) {
        if (sourceText[cursor] === '{') depth += 1
        else if (sourceText[cursor] === '}') depth -= 1
        cursor += 1
      }
      const body = sourceText.slice(bodyStart, cursor - 1)
      rules.set(selector, body.includes('{') ? '' : body)
      selectorStart = cursor
      continue
    }
    if (character === '}') selectorStart = cursor + 1
    cursor += 1
  }
  ruleCache.set(sourceText, rules)
  return rules
}

function ruleBody(selectorText) {
  for (const [selector, body] of parseRules(css)) {
    if (selector.split(',').map(entry => entry.trim()).includes(selectorText)) return body
  }
  return null
}

function declarations(selectorText) {
  const body = ruleBody(selectorText)
  assert.ok(body !== null, `CSS rule for ${selectorText} must exist`)
  return body
}

const prefixes = ['ab-sidebar', 'ab-agent-browser']

test('status tokens: every --ab-motion alias is defined with --ds-* tokens and sensible fallbacks', () => {
  for (const root of ['.ab-sidebar-root', '.ab-agent-browser-window']) {
    const block = declarations(root)
    assert.match(block, /--ab-motion:\s*var\(--ds-transition-duration,\s*0\.2s\)\s+var\(--ds-ease-in-out,\s*cubic-bezier\([^)]*\)\)/u)
    assert.match(block, /--ab-motion-in:\s*var\(--ds-transition-duration-fast,\s*0\.1s\)/u)
    assert.match(block, /--ab-motion-out:\s*var\(--ds-transition-duration-slow,\s*0\.3s\)/u)
    assert.match(block, /--ab-icon-size:\s*12px/u)
  }
})

test('motion: hover, focus and toolbar rules declare transitions on interactive surfaces', () => {
  for (const prefix of prefixes) {
    assert.match(declarations(`.${prefix}-button`), /transition:[^;]*background-color[^;]*var\(--ab-motion\)/u)
    assert.match(declarations(`.${prefix}-toolbar`), /transition:[^;]*background-color[^;]*var\(--ab-motion\)/u)
    assert.match(declarations(`.${prefix}-address`), /transition:[^;]*border-color[^;]*var\(--ab-motion\)/u)
  }
})

test('motion gate: prefers-reduced-motion turns every transition and animation off', () => {
  const gate = /@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/u.exec(css)
  assert.ok(gate, 'a prefers-reduced-motion gate must exist')
  assert.match(gate[1], /\.ab-sidebar-root \*/u)
  assert.match(gate[1], /\.ab-agent-browser-window \*/u)
  assert.match(gate[1], /transition:\s*none\s*!important/u)
  assert.match(gate[1], /animation:\s*none\s*!important/u)
})

test('contrast gate: forced-colors re-asserts CanvasText borders and focus outlines', () => {
  const gate = /@media \(forced-colors: active\)\s*\{([\s\S]*?)\n\}\n/u.exec(css)
  assert.ok(gate, 'a forced-colors gate must exist')
  assert.match(gate[1], /\.ab-sidebar-toolbar,/u)
  assert.match(gate[1], /border:\s*1px solid CanvasText/u)
  assert.match(gate[1], /outline:\s*2px solid CanvasText/u)
  assert.match(gate[1], /backdrop-filter:\s*none/u)
})

test('hover: both button styles and the dock button use the interactive overlay tokens', () => {
  for (const prefix of prefixes) {
    assert.match(declarations(`.${prefix}-button:hover`), /background:\s*var\(--dsw-alias-interactive-bg-hover\)/u)
  }
  assert.match(declarations('.ab-agent-browser-dock:hover'), /background:\s*var\(--dsw-alias-interactive-bg-hover\)/u)
  assert.match(css, /\.ab-sidebar-button:active,\s*\n\.ab-sidebar-button\[aria-pressed='true'\],\s*\n\.ab-sidebar-button\[data-pressed='true'\] \{ background: var\(--dsw-alias-interactive-bg-active\)/u)
  assert.doesNotMatch(css, /\.ab-(sidebar|agent-browser)-button:hover \{ background: var\(--dsw-alias-bg-layer/u)
})

test('toolbar: both toolbars are translucent floating pills with blur and 12px radius', () => {
  assert.match(declarations('.ab-sidebar-toolbar'), /height:\s*32px/u)
  for (const prefix of prefixes) {
    const toolbar = declarations(`.${prefix}-toolbar`)
    assert.match(toolbar, /backdrop-filter:\s*var\(--ab-blur-(sm|lg)\)/u)
    assert.match(toolbar, /color-mix\(in srgb, var\(--dsw-alias-bg-layer-1, #111827\) 90%, transparent\)/u)
    assert.match(toolbar, /border-radius:\s*(12px|clamp\(8px, 1\.4cqw, 12px\))/u)
  }
  assert.match(declarations('.ab-sidebar-toolbar'), /margin:\s*8px/u)
})

test('typography: every CSS font-size declares a floor of at least 12px', () => {
  const offenders = []
  for (const [, size] of css.matchAll(/font-size:\s*([^;]+);/gu)) {
    const pxValues = [...size.matchAll(/(\d+(?:\.\d+)?)px/gu)].map(match => Number(match[1]))
    if (pxValues.length === 0 || pxValues.some(value => value < 12)) offenders.push(size.trim())
  }
  assert.deepEqual(offenders, [], 'font-size values below 12px are not allowed in the token layer')
})

test('borders: container rings stay l2 while control strokes step up to l3 and hover to l4', () => {
  for (const prefix of prefixes) {
    assert.match(declarations(`.${prefix}-toolbar`), /border:\s*0\.5px solid var\(--dsw-alias-border-l2\)/u)
    assert.match(declarations(`.${prefix}-status`), /border:\s*0\.5px solid var\(--dsw-alias-border-l2\)/u)
    assert.match(declarations(`.${prefix}-address`), /border:\s*0\.5px solid var\(--dsw-alias-border-l3\)/u)
    assert.match(declarations(`.${prefix}-dialog-panel`), /border:\s*0\.5px solid var\(--dsw-alias-border-l3\)/u)
    assert.match(declarations(`.${prefix}-address:hover`), /border-color:\s*var\(--dsw-alias-border-l4\)/u)
  }
  assert.match(css, /box-shadow: inset 0 0 0 1\.5px var\(--dsw-alias-border-l4\)/u)
})

test('status kinds: both status pills mix 10-15% state tints instead of flat text recolour', () => {
  for (const prefix of prefixes) {
    assert.match(declarations(`.${prefix}-status`), /animation:\s*ab-pop-in var\(--ab-motion-out\) both/u)
    assert.match(declarations(`.${prefix}-status[data-kind='error']`), /color-mix\(in srgb, var\(--dsw-alias-state-error-primary, #ef4444\) 12%, transparent\)/u)
    assert.match(declarations(`.${prefix}-status[data-kind='approval']`), /color-mix\(in srgb, var\(--dsw-alias-state-warn-primary, #f59e0b\) 12%, transparent\)/u)
    assert.match(declarations(`.${prefix}-status[data-kind='ready']`), /var\(--ab-business\)/u)
  }
  assert.doesNotMatch(css, /--dsw-alias-state-danger-primary|--dsw-alias-state-warning-primary/u)
})

test('dialogs: overlay and panel entrance rides the shared motion tokens', () => {
  for (const prefix of prefixes) {
    assert.match(declarations(`.${prefix}-dialog`), /animation:\s*ab-fade-in var\(--ab-motion-in\) both/u)
    assert.match(declarations(`.${prefix}-dialog-panel`), /animation:\s*ab-pop-in var\(--ab-motion-in\) both/u)
  }
  assert.match(css, /@keyframes ab-fade-in \{/u)
  assert.match(css, /@keyframes ab-pop-in \{/u)
})

test('hygiene: every hex in the stylesheet is a var() fallback; new colors are semantic tokens only', () => {
  const bare = []
  for (const line of css.split('\n')) {
    const withoutFallbacks = line.replace(/var\([^()]*\)/gu, 'var()')
    if (/#(?:[0-9a-fA-F]{3,8})\b/u.test(withoutFallbacks)) bare.push(line.trim())
  }
  assert.deepEqual(bare, [], 'hex literals may only appear inside var() fallbacks')
})

test('icons: toolbar buttons size their glyphs through the shared icon token', () => {
  for (const prefix of prefixes) {
    assert.match(declarations(`.${prefix}-button > svg`), /width:\s*var\(--ab-icon-size\)/u)
    assert.match(declarations(`.${prefix}-button > svg`), /height:\s*var\(--ab-icon-size\)/u)
  }
})
