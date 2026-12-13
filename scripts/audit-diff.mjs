// AUDIT-DIFF generator — doc↔code reconciliation for the release tree.
//
// WHY: audit #1 was not a typo, it was a missing control. The README claimed
// `firewallMode: best-effort` while the code shipped `required`. A reviewer
// caught it; a grep would have. This script is that grep, made repeatable:
// it parses the README's claims, reads the authoritative code values, and
// prints a HIT/MISS table. Every row is derived, none is hand-copied.
//
// USAGE
//   node scripts/audit-diff.mjs              # reconcile against recorded counts
//   node scripts/audit-diff.mjs --measure    # re-run npm test, refresh counts, reconcile
//
// Exit code is 0 only when every row is HIT. A MISS is a release blocker.

import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const read = p => fs.readFileSync(path.join(repo, p), 'utf8')
const COUNTS_PATH = 'AUDIT-EVIDENCE/measured-test-counts.json'

// ---------------------------------------------------------------- measurement
// Counts come from a real `npm test` run. They are recorded to a file with
// provenance (commit, date, per-suite totals) so the reconciliation is
// reproducible without re-running a 4-minute suite, and so nobody can quietly
// edit a number to make a row go green.
function measureCounts() {
  process.stderr.write('measuring: running npm test (this takes a few minutes)...\n')
  let out = ''
  try {
    out = execFileSync('npm', ['test'], { cwd: repo, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  } catch (error) {
    // npm test exiting non-zero still carries the per-suite summaries we need;
    // keep them, and let the caller see the failure via the recorded status.
    out = `${error.stdout ?? ''}`
    process.stderr.write('measuring: npm test exited non-zero; recording counts anyway (status=FAIL)\n')
  }
  const suites = [...out.matchAll(/ℹ tests (\d+)[\s\S]{0,200}?ℹ pass (\d+)[\s\S]{0,120}?ℹ fail (\d+)[\s\S]{0,120}?ℹ skipped (\d+)/gu)]
    .map((m, i) => ({ suite: i + 1, tests: +m[1], pass: +m[2], fail: +m[3], skipped: +m[4] }))
  const sum = k => suites.reduce((a, s) => a + s[k], 0)
  if (suites.length === 0) throw new Error('no node --test summaries found in npm test output')
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
  const record = {
    provenance: {
      measuredAt: new Date().toISOString(),
      commit,
      command: 'npm test',
      note: 'per-suite node --test totals, in execution order: computer-use, tools, client, host, bridge-bundle, contracts, provider, installer',
    },
    suites,
    totals: { tests: sum('tests'), pass: sum('pass'), fail: sum('fail'), skipped: sum('skipped') },
  }
  fs.mkdirSync(path.join(repo, 'AUDIT-EVIDENCE'), { recursive: true })
  fs.writeFileSync(path.join(repo, COUNTS_PATH), `${JSON.stringify(record, null, 2)}\n`)
  return record
}

function loadCounts() {
  const p = path.join(repo, COUNTS_PATH)
  if (!fs.existsSync(p)) {
    throw new Error(
      `missing ${COUNTS_PATH}.\n` +
      `Run: node scripts/audit-diff.mjs --measure\n` +
      `(Refusing to emit a table with '?' counts: an unmeasured number would be a fake HIT.)`,
    )
  }
  return JSON.parse(fs.readFileSync(p, 'utf8'))
}

// ------------------------------------------------------------------ extraction
const schemaDefault = (src, key) => {
  const re = new RegExp(`${key}\\s*:[^\\n]*?\\.default\\(([^)]+)\\)`, 'u')
  return re.exec(src)?.[1] ?? null
}
const ymlScalar = (src, key) => new RegExp(`^\\s*${key}:\\s*(\\S+)\\s*$`, 'mu').exec(src)?.[1] ?? null
const pkgVersion = p => JSON.parse(read(p)).version
const bare = v => String(v).replace(/^['"]|['"]$/gu, '')

const readme = read('README.md')
const agentReadme = read('packages/agent-browser/README.md')
const host = read('packages/agent-browser/packages/host/index.js')
const tools = read('packages/agent-browser/packages/tools/src/config.ts')
const patch = read('packages/agent-browser/cordis.patch.yml')

const rows = []
const add = (doc, claim, code, ok, evidence) =>
  rows.push({ doc, claim, code, verdict: ok ? 'HIT' : 'MISS', evidence })
const cmp = (doc, name, claimed, actual, evidence) =>
  add(doc, `${name} = \`${claimed}\``, `\`${actual}\``, bare(claimed) === bare(actual), evidence)

const schemaFirewall = bare(schemaDefault(host, 'firewallMode'))
const patchFirewall = ymlScalar(patch, 'firewallMode')

// 1 — firewallMode: the exact failure audit #1 caught. Check every semantic
// README site by content, never by fixed line number: documentation edits must
// not turn a correct claim into a false MISS (or hide a real contradiction).
const readmeLines = readme.split('\n')
const firewallSites = [
  ['security-layer claim', line => /on by default/iu.test(line) && /firewallMode/iu.test(line)],
  ['quick-start note', line => /The default\s+`?firewallMode/iu.test(line)],
  ['config table Default cell', line => /^\|\s*agent-browser\s*\|\s*`firewallMode`\s*\|/iu.test(line)],
]
for (const [label, select] of firewallSites) {
  const index = readmeLines.findIndex(select)
  const line = index >= 0 ? readmeLines[index] : ''
  const claimed = /firewallMode[^\n]*?`?(required|best-effort|off)`?/u.exec(line)?.[1]
  cmp('README.md', `firewallMode (${label})`, claimed ?? '(absent)', patchFirewall,
    index >= 0 ? `README.md:${index + 1} vs cordis.patch.yml:17` : 'required README claim is absent')
}
add('(code↔code)', 'Schema default vs shipped patch', `\`${patchFirewall}\``,
  schemaFirewall === patchFirewall, 'index.js:30 ↔ cordis.patch.yml:17')
add('README.md', 'best-effort escape hatch documented, not defaulted',
  '`best-effort` mentioned', /best-effort/u.test(readme) && patchFirewall === 'required',
  'README explains the no-root mode while the shipped default stays `required`')

// 2 — the rest of the config table. Locate each row by its key rather than a
// brittle absolute line number, and fail closed when the row is missing.
const configRow = key => {
  const index = readmeLines.findIndex(line =>
    new RegExp(`^\\|\\s*agent-browser\\s*\\|[^|]*\`${key}\`[^|]*\\|`, 'iu').test(line))
  return index >= 0 ? readmeLines[index] : ''
}
const tableValue = line => {
  const cells = line.split('|').map(cell => cell.trim())
  return bare((cells[3] ?? '').replace(/`/gu, ''))
}
cmp('README.md', 'navigationPolicy', tableValue(configRow('navigationPolicy')) || '(absent)',
  bare(schemaDefault(tools, 'navigationPolicy')), 'README config table row navigationPolicy')
cmp('README.md', 'approvalLifetime', tableValue(configRow('approvalLifetime')) || '(absent)',
  bare(schemaDefault(tools, 'approvalLifetime')), 'README config table row approvalLifetime')
for (const k of ['blockPrivateNetwork', 'egressProxy']) {
  const line = configRow(k)
  const cell = bare((line.split('|')[3] ?? '').replace(/`/gu, ''))
  const values = cell.split('/').map(part => part.trim())
  const index = k === 'blockPrivateNetwork' ? 0 : 1
  cmp('README.md', k, values[index] || '(absent)',
    schemaDefault(host, k), `README config table row ${k}`)
}

// 3 — every path, anchor and generic filename the README names
// GitHub's slugger: lowercase -> drop everything not [a-z0-9 -] (so '&' vanishes
// and leaves both surrounding spaces) -> trim -> EACH space becomes one hyphen.
// Collapsing runs is the classic mistake: '## Method & provenance' is really
// '#method--provenance', double hyphen included.
const slug = s => s.toLowerCase().replace(/[^a-z0-9 -]/gu, '').trim().replace(/ /gu, '-')
const headings = [...readme.matchAll(/^#{1,6}\s+(.+)$/gmu)].map(m => `#${slug(m[1].trim())}`)
const tokens = new Set()
for (const m of readme.matchAll(/\]\(([^)]+)\)/gu)) tokens.add(m[1])
for (const m of readme.matchAll(/`([A-Za-z0-9_./-]+\.(?:md|sh|mjs|js|json|png|yml))`/gu)) tokens.add(m[1])

for (const t of [...tokens].sort()) {
  if (/^https?:/u.test(t)) continue
  if (t.startsWith('#')) {
    add('README.md', `anchor \`${t}\``, headings.includes(t) ? 'heading exists' : 'no such heading',
      headings.includes(t), 'in-page anchors checked against GitHub slug rules')
    continue
  }
  const rel = t.replace(/^\.\//u, '')
  if (fs.existsSync(path.join(repo, rel))) {
    add('README.md', `path \`${t}\``, 'exists', true, `fs.existsSync(${rel})`)
    continue
  }
  if (rel === 'apps/cli/package.json') {
    add('README.md', `path \`${t}\``, 'DSH-install path (deliberately not in repo)', true,
      'README describes it as a path inside a DSH install/checkout')
    continue
  }
  if (!rel.includes('/')) {
    const n = Number(execFileSync('sh', ['-c', `git ls-files | grep -c '/${rel}$' || true`], { cwd: repo, encoding: 'utf8' }).trim())
    add('README.md', `filename \`${t}\``, `${n} such file(s) in repo`, n > 0, `git ls-files | grep -c '/${rel}$'`)
    continue
  }
  add('README.md', `path \`${t}\``, 'MISSING', false, `fs.existsSync(${rel})`)
}

// 4 — version train: one version across the five shipped manifests, no stale claims
const versions = {
  'root package.json': pkgVersion('package.json'),
  'agent-browser': pkgVersion('packages/agent-browser/package.json'),
  'computer-use': pkgVersion('packages/computer-use/package.json'),
  'browser-bridge': pkgVersion('packages/browser-bridge/package.json'),
  'bridge-bundle': pkgVersion('packages/browser-bridge/bundle/package.json'),
}
const uniq = new Set(Object.values(versions))
for (const [k, v] of Object.entries(versions)) {
  add('(code↔code)', `version ${k}`, `\`${v}\``, uniq.size === 1, 'all five manifests must share one release-train version')
}
const stale = /0\.2\.8\s+runtime/u.test(agentReadme) || /0\.2\.8\s+runtime/u.test(readme)
add('README.md', 'no stale `0.2.8 runtime` claim', stale ? 'still present' : 'absent', !stale,
  'grep "0.2.8 runtime" in both READMEs')

// 5 — test counts vs the recorded measurement.
// ⚠ The README's numbers must be PARSED, never hard-coded here. A literal '606' in
// this script would re-enact the exact failure this repo has catalogued twice
// (stale '0.2.8 runtime' claims; version literals that go red on every bump): the
// gate would then assert a number instead of reconciling one. Parsing keeps the
// check honest — README claims X, the measured run says Y, HIT iff X===Y.
const counts = process.argv.includes('--measure') ? measureCounts() : loadCounts()
const t = counts.totals
const s = counts.suites
const agentBrowser = (s[1]?.tests ?? 0) + (s[2]?.tests ?? 0) + (s[3]?.tests ?? 0) // tools+client+host
const bridge = s.slice(4).reduce((a, x) => a + x.tests, 0) // bundle+contracts+provider+installer
const num = m => (m == null ? Number.NaN : Number(m))
const quick = /npm test\s+#\s*(\d+) unit \+ contract tests \((\d+) agent-browser, (\d+) computer-use, (\d+) browser-bridge\)/u.exec(readme)
const bundle = /(\d+) unit\/contract tests across this bundle \((\d+) Host, (\d+) client, (\d+) tools\)/u.exec(readme)
const claim = (label, claimed, measured, where) =>
  add('README.md', `${label} = ${claimed}`, `\`${measured}\``, claimed === measured, where)
claim('`npm test` total', num(quick?.[1]), t.tests, `AUDIT-EVIDENCE/${COUNTS_PATH} totals.tests`)
claim('agent-browser bundle', num(quick?.[2]), agentBrowser, 'tools+client+host suite totals')
claim('computer-use bundle', num(quick?.[3]), s[0]?.tests, 'computer-use node --test total')
claim('browser-bridge bundles', num(quick?.[4]), bridge, 'bundle+contracts+provider+installer totals')
claim('Host bundle', num(bundle?.[2]), s[3]?.tests, 'host node --test total')
claim('client bundle', num(bundle?.[3]), s[2]?.tests, 'client node --test total')
claim('tools bundle', num(bundle?.[4]), s[1]?.tests, 'tools node --test total')
add('README.md', 'both count lines parse to numbers',
  quick && bundle ? 'parsed' : 'UNPARSEABLE', Boolean(quick && bundle),
  'README agent-browser test-count line and quick-start `npm test` line must keep this exact shape')
add('(measured)', 'recorded run has zero failures', `${t.fail} failed / ${t.skipped} skipped`,
  t.fail === 0, `measured at commit ${counts.provenance.commit.slice(0, 7)} on ${counts.provenance.measuredAt}`)

// ---------------------------------------------------------------------- render
const hits = rows.filter(r => r.verdict === 'HIT').length
const misses = rows.filter(r => r.verdict === 'MISS')

let md = '# AUDIT-DIFF — 文档 ↔ 代码逐值对账\n\n'
md += '> 本文件每一行由 `scripts/audit-diff.mjs` **机械解析** README 与代码真值后输出，无人工抄写数值。\n'
md += '> 判定只有两种：`HIT`（文档与代码一致）/ `MISS`（不一致）。**存在 MISS 即视为发布阻断。**\n\n'
md += `**对账项 ${rows.length}：HIT ${hits} / MISS ${misses.length}。**\n\n`
md += `测试计数取自 \`AUDIT-EVIDENCE/measured-test-counts.json\`（commit \`${counts.provenance.commit.slice(0, 7)}\`，`
md += `${counts.provenance.measuredAt} 实测）：**tests ${t.tests} / pass ${t.pass} / fail ${t.fail} / skipped ${t.skipped}**。\n\n`
md += '| # | 文档来源 | 文档声称 | 代码真值 | 判定 | 证据 |\n|---|---|---|---|---|---|\n'
rows.forEach((r, i) => {
  md += `| ${i + 1} | ${r.doc} | ${r.claim} | ${r.code} | **${r.verdict}** | ${r.evidence} |\n`
})
md += '\n## MISS 明细\n\n'
md += misses.length === 0
  ? `无。全部 ${rows.length} 项文档声称与代码真值一致。\n`
  : misses.map(r => `- ${r.doc}：声称 ${r.claim}，实为 ${r.code}（${r.evidence}）\n`).join('')
md += '\n## 复现\n\n```bash\n'
md += '# 1. 实测并记录各套件 totals（写入 AUDIT-EVIDENCE/measured-test-counts.json）\n'
md += 'node scripts/audit-diff.mjs --measure\n'
md += '# 2. 仅对账（读已记录的实测值，不重跑测试）\n'
md += 'node scripts/audit-diff.mjs\n'
md += '# 3. 抽查最关键的两行真值\n'
md += "sed -n '30p' packages/agent-browser/packages/host/index.js    # .default('required')\n"
md += "sed -n '17p' packages/agent-browser/cordis.patch.yml         # firewallMode: required\n"
md += '```\n'

fs.writeFileSync(path.join(repo, 'AUDIT-DIFF.md'), md)
console.log(`AUDIT-DIFF.md: ${rows.length} rows, HIT=${hits} MISS=${misses.length}`)
if (misses.length) {
  misses.forEach(m => console.error(`  MISS ${m.doc} — ${m.claim} → ${m.code}`))
  process.exit(1)
}
