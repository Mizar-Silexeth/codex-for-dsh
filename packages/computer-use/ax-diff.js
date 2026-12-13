/**
 * Bounded line diff for AX snapshots.
 * Adapted from dsh-claude-cua src/diff.js (MIT, © 2026 dsh-claude-cua contributors).
 * See THIRD_PARTY_NOTICES.md. The 400-line bound keeps adversarial or accidental
 * huge accessibility trees from turning one comparison into unbounded work.
 */
export const MAX_DIFF_LINES = 400

function boundedLines(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  return { lines: lines.slice(0, MAX_DIFF_LINES), truncated: lines.length > MAX_DIFF_LINES }
}

function lcs(a, b) {
  const rows = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1))
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      rows[i][j] = a[i - 1] === b[j - 1]
        ? rows[i - 1][j - 1] + 1
        : Math.max(rows[i - 1][j], rows[i][j - 1])
    }
  }
  return rows
}

/** Compare two AX text observations without claiming native revision semantics. */
export function diffAxText(previous, next) {
  const a = boundedLines(previous)
  const b = boundedLines(next)
  const rows = lcs(a.lines, b.lines)
  const ops = []
  let i = a.lines.length
  let j = b.lines.length
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a.lines[i - 1] === b.lines[j - 1]) {
      ops.push({ kind: 'same', line: a.lines[i - 1] })
      i--; j--
    } else if (j > 0 && (i === 0 || rows[i - 1][j] < rows[i][j - 1])) {
      ops.push({ kind: 'add', line: b.lines[j - 1] })
      j--
    } else {
      ops.push({ kind: 'remove', line: a.lines[i - 1] })
      i--
    }
  }
  ops.reverse()

  const added = []
  const removed = []
  const changed = []
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].kind === 'remove' && ops[k + 1]?.kind === 'add') {
      changed.push({ before: ops[k].line, after: ops[k + 1].line })
      k++
    } else if (ops[k].kind === 'add' && ops[k + 1]?.kind === 'remove') {
      changed.push({ before: ops[k + 1].line, after: ops[k].line })
      k++
    } else if (ops[k].kind === 'add') added.push(ops[k].line)
    else if (ops[k].kind === 'remove') removed.push(ops[k].line)
  }
  return {
    added,
    removed,
    changed,
    unchanged: ops.filter(op => op.kind === 'same').length,
    truncated: a.truncated || b.truncated,
  }
}
