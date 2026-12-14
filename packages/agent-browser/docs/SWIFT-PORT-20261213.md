# Page-sweep adaptation — what was ported, what was refused, what it costs

Companion to `docs/SWIFT-FIX-20261214.md` (the independent review round that tightened this feature)
and to `README.md` → *Page-sweep reduction, snapshot cost and difference lines*.

Upstream behavior was studied from the packaged bundles of an in-app browser at the interface level.
That study's evidence chain — rule-by-rule predicates, the grade of each claim, the reprobes — is
maintained **outside** this repository by design (root README → *Method & provenance*). This document
states only what the shipped code does, which predicates it refused to adopt, and what the result costs.
Every number here has a command in §8 and comes from a run against this tree.

Vocabulary used in code comments: **direct** (read off the artifact), **inferred** (strong, not proven),
**open** (unresolved — a gate depending on it stays closed).

---

## §1 The nine sweep stages: adopted, refused, pending

| # | Upstream stage | Status here | Where / why not |
|---:|---|---|---|
| 0 | `associateTitleUIElements` | **refused** | DSH's `name` already comes from CDP `Accessibility.getFullAXTree`, whose AXName folds `aria-labelledby`/`title` together. Re-implementing title association on top of it redoes work the browser already did. |
| 1 | `flattenIntoSelectableAncestor` | **refused** | Its promote leg needs "descendant value usable **and** `typeCode != 2`"; the meaning of `typeCode` is only *inferred*, and both abort guards are *open*. One missing predicate is enough to keep the gate closed. |
| 2 | `pruneNonDescriptiveSubtrees` | **refused + pinned by a reverse rod** | Its first clause is `contextType != 0`, and raw `0` is almost certainly the full-tree context — i.e. upstream does not prune in that context at all. DSH snapshots are full-tree, so porting it as a pruner would delete every nameless clickable target. `S-NEG-1` exists to keep that mis-port from ever landing green. |
| 3 | `pruneEmptyDisabledElements` | **adopted, reshaped** | Four gates kept in shape (`isEnabled` / `isFocused` / `children` / `hasDescriptiveAttributes`), split into mark-then-confirm (§2-1). Links and `aria-disabled` surfaces are exempt (§2-4). |
| 4 | `mergeSingleItemGroups` | **adopted, minus one gate** | `group ∧ ¬selectable ∧ ¬focused ∧ ¬descriptive ∧ one child` → the child replaces the parent, and the `.replaced` restart loop is copied (bounded; `reduction.replacedRestarts` reports the rounds). Not copied: the extra "child `kind < 2`" gate — that field's meaning never closed, and guessing a gate is worse than merging one level less. |
| 5 | `flattenRedundantHierarchy` | **adopted, with a child-side gate** | Same-role comparison, children spliced up, exit `.transformed` (in place, no restart). Every *child* being merged is re-checked for descriptiveness, interactivity, focus and focusability (§2-4) — a branch with a labeled or focusable child is left alone. |
| 6 | `flattenRepetitiveStaticText` | **deliberately not enabled** | Its direction is "*child* text contains *parent* text", opposite to stage 8's "adjacent siblings". Enabling both lets two rules rewrite the same text and no accounting stays honest. Needs real-page samples validated on their own. |
| 7 | `flattenLinksIntoMarkdownText` | **pending a maintainer decision** | Upstream demotes a link to `staticText` and clears its children. In DSH `nodeId` is an **action handle**: changing the role moves the click target onto a synthetic node. That is a behavior change, not a load reduction. |
| 8 | `mergeTextOnlySiblings` | **adopted, effectively inert on real pages** | Guards `isSelectable` / `isFocusable` / `children ≥ 2` / maximal run > 1, plus a conservative membership rule (§2-3). Because real Chromium reports `#text` members with `attributes: null`, visibility is usually unestablishable ⇒ runs are left un-merged and members return to the linear filter, counted in `unmergedTextRuns`. |
| — | `differenceLines` | **adopted in shape; two things not copied** | Empty diff is a valid answer; over-budget means **send everything, send no fragment**. Not copied: the budget number (*open*) and the upstream diff algorithm (*open*) — this one diffs by element identity + rendered line, and the line carries role/name/value/geometry so `unchanged` means truly unchanged. |
| — | driver scheduling order | **adopted** | `SNAPSHOT_PIPELINE` keeps all nine slots **including the inert ones**, so the executed sequence can be reconciled position-by-position instead of four stages pretending to be nine. |
| — | truncation observability | **adopted and extended** | DSH used to report a single `truncated` boolean collapsing "candidate window / node cap / character budget" into one `true`. Now `truncation.{reason,limits,candidatesTotal,considered,preSweepTotal,dropped}`; `truncated`'s old meaning is unchanged and pinned by a reverse rod. |
| — | safety surface (no upstream counterpart) | **adopted** | Deletion and merging always skip interactive / text-surface / focusable / editable roles and cannot touch an element whose visibility is unproven. |

**Net:** four of nine stages adopted (3/4/5/8 — stage 8 conservatively inert in practice), three
refused for lack of evidence (0/1/6), one pending a decision (7), one inert in a full-tree context by
construction (2, with a reverse rod against mis-porting it).

---

## §2 Why the shape had to change on the way in

### 2-1 Two phases: a delete predicate may not land before the DOM attributes do

The upstream stages run on one element tree where identity, visibility and "is this a credential
field" all arrive together. DSH gets them in two steps:

```
Accessibility.getFullAXTree  ← the only place the rule predicates exist (role/name/value/properties)
DOM.describeNode             ← where type=password / type=file / contenteditable becomes visible
```

So the "disabled + nameless + leaf" delete set **cannot be deleted while attributes are unknown**: it
may be exactly a disabled password field. Hence stage 3 marks in `sweep.js`, and `snapshot.js`
rescues (`reduction.rescuedEmptyDisabled`) or confirms (`removedEmptyDisabled`) after the attributes
arrive. If attributes cannot be fetched at all, **nothing is deleted**. Cost, measured: a confirmed
delete still pays one `DOM.describeNode`, but saves a `DOM.getBoxModel` (§5).

### 2-2 The projection must re-link across filtered levels

Stages 4/5/8 reason about *adjacent siblings* and *the only child*. The AX projection therefore
re-parents children of ignored or filtered nodes; without that, "adjacent" and "single child" are
computed against a tree the page does not have, and every one of those predicates silently lies.
Sibling order comes from `childIds`, never from arrival order.

### 2-3 Merging is vetoable, and "unknown" is not "visible"

Stage 8 folds adjacent StaticText into one line. If a member hangs off a `display:none` subtree, the
pre-sweep path drops it as hidden — so a naive merge would move invisible text into the visible
snapshot. That is a prompt-injection vector, not a saving. Members are recorded (`dshMergedMembers`)
and re-checked one by one; but the real constraint is stronger: a StaticText's `#text` node answers
`DOM.describeNode` with `attributes: null`, which means visibility **cannot be established**. This
tree treats that as a veto: the run is not merged, members go back to the linear filter, and
`unmergedTextRuns` counts the veto. Secret-shaped members (`sk-…`) never enter a run at all.

### 2-4 Tightenings added by the review round

- Stage 5 checks the **child** side, not only the parent: a labeled or focusable child keeps its branch
  intact (otherwise an `aria-label` disappears from the model's picture, or an action handle is folded
  into a synthetic line).
- Stage 3 exempts links and rescues `aria-disabled`-only elements: in the Web, `aria-disabled` is
  advisory and the element is still clickable. Native `<button disabled>` is still pruned.
- Structural transforms may not swallow a node that stage 3 marked; the invariant
  `markedEmptyDisabled === removedEmptyDisabled + rescuedEmptyDisabled` is asserted, not assumed.

Details and the finding-by-finding ledger: `docs/SWIFT-FIX-20261214.md`.

---

## §3 Field mapping (upstream predicate → CDP), with the grade of each mapping

| Upstream predicate | CDP counterpart | Grade | Note |
|---|---|---|---|
| `isEnabled` | `!properties.disabled` | name direct; mapping **inferred** | |
| `isFocused` | `properties.focused` | inferred | |
| `isFocusable` | `properties.focusable` | inferred | stage 8's guard B — **not** `isFocused` |
| `isSelectable` | no counterpart → conservative union `isActionHandle` (interactive ∪ focusable ∪ editable) | DSH-side construction | prefer changing structure less over guessing an attribute |
| `isEditable` | `properties.editable` is a **token** (`plaintext`/`richtext`), not a boolean | direct, corrected in review | `Boolean('plaintext')`-style truthiness is always true; `isEditableSurface()` handles the token shape |
| `hasDescriptiveAttributes` | `name ∨ description ∨ non-empty value ∨ role==image` | direct for the generic form | CDP folds `title`/`placeholder` into `name`; this port does not pretend to separate them |
| `children` | `childIds` + `parentId` projection | direct | see §2-2 |
| child `kind` | none | **open** | ⇒ stage 4's extra gate not copied |
| `typeCode != 2` | none | **inferred only** | ⇒ stage 1 not enabled |
| `contextType != 0` | none (DSH has one context) | **open** | ⇒ stage 2 not enabled + `S-NEG-1` |
| ChangeO none/insert/update/remove | `difference` fork kinds | direct | |
| difference-line budget | — | **open** | ⇒ `differenceLineBudget` default 32 is a DSH engineering value |

---

## §4 Contract: three blocks, validated, and version-paired

`packages/tools/src/validation.ts` accepts `truncation` / `reduction` / `difference` as **optional**
snapshot fields and validates them **fail closed**: a Host that misreports is an error, an over-long
`runOrder` is rejected rather than quietly truncated, and any size-capped array (`lines`, `added`,
`removed`, `updated`) that was trimmed must say `truncated:true` — including `updated`, whose flag was
missing in an earlier draft. The reverse direction is pinned too: the optional whitelist may only
contain keys the default path can actually emit, so the contract cannot hoard fields that never appear.

Host and tools ship **from the same commit** and their `exported-artifact` rods assert the same version
floor by reading each other — a one-sided bump breaks the build loudly instead of drifting.

---

## §5 Cost and benefit, measured (not estimated)

`node scripts/measure-snapshot-sweep.mjs` against real headless Chromium on a `data:` URL page:
25 single-child wrappers, nested same-role lists, paragraphs chopped by inline elements, two disabled
empty buttons, a text and a password surface, one `display:none` region — 130 AX nodes.
Raw output: `docs/evidence-swift-sweep-measure.json`.

| Metric | `reduce:false` | `reduce:true` | delta |
|---|---:|---:|---:|
| nodes in the snapshot | 81 | **53** | **−28 (−35 %)** |
| snapshot JSON bytes (model-visible) | 11,755 | **8,544** | **−3,211 (−27 %)** |
| └ nodes array alone | 10,693 | 7,391 | −3,302 |
| └ the three observability blocks | 0 | **823** | +823 (this feature's own overhead) |
| visible text characters | 242 | 242 | **0** |
| per-node CDP round trips | 167 | **111** | −56 (−33 %) |
| └ `DOM.getBoxModel` | 83 | 53 | −30 |

All-off state (`snapshotReduction:false` **and** `differenceLines:false`): the three keys are absent
(`observabilityKeysPresent: []`), the nodes array is **byte-identical** to the un-swept capture
(10,693 vs 10,693, difference **0**), and CDP round trips are identical (167 vs 167).

Reading:

1. The saving is dominated by node count and bytes: every DSH node carries four bounds numbers plus
   `nodeId` and `role`, so wrapper noise costs far more than the text it carries.
2. The observability blocks cost 823 B **per snapshot**; net is still −3,211 B. `truncation` alone
   (~200 B) is the only way to tell *why* a snapshot is short, so it stays whenever either switch is on.
3. These numbers are **lower** than the −44 % / −36 % an earlier draft advertised. The gap is not
   measurement noise: it is exactly the portion of the saving that independent review showed to be
   over-deletion (labeled children, `aria-disabled` links) and an injection vector (unverifiable text
   members). A smaller saving that survives contact with the threat model is the point.
4. Difference lines are real and readable in the same run: two shots of the same page →
   `available:true, reason:'unchanged', lines:[]`; after editing one button's label → a `~ / + / -`
   triple carrying identity and geometry, whose `removed` line now names the id the element had in the
   baseline; over budget → `reason:'budget-exceeded'` with **no lines at all** and the full node set
   delivered.
   0.2.17 changed one row of this reading, and it is recorded rather than smoothed over: with ids that
   no longer move, switching the sweep off on a page already snapshotted with it on is a **smaller**
   diff than it used to be (`changed`, 29 added / 1 removed / 1 updated = 31 lines against the budget
   of 32) where on 0.2.16 the same tick reported 81 lines and was refused as `budget-exceeded`. The
   refusal path is unchanged in code and still pinned by `S-06`; what moved is that positional ids used
   to inflate a partial-restore diff into a fake full-tree change.
5. Prefix cache: untouched. Only snapshot *results* changed shape; the tool table and guidance text did
   not, so this costs zero prompt-cache invalidation.

---

## §6 UNVER / open items (carried honestly)

| # | Item | State |
|---|---|---|
| U1 | stage 1's `typeCode`, stage 4's child `kind` | not ported; needs one runtime probe on the upstream side |
| U2 | stage 2's `contextType` semantics | handled as "DSH ≈ full tree ⇒ do not prune"; `S-NEG-1` pins the mis-port shape |
| U3 | the diff budget number | DSH value 32; the upstream threshold is open |
| U4 | the upstream diff algorithm | this port uses element identity + rendered line |
| U5 | the cost table rests on **one** synthetic page (130 AX nodes) | measured and reproducible; real-site distribution is not claimed (this round refused outbound traffic by rule) |
| U6 | two client window-lifecycle E2Es are environment-flaky (`CVDisplayLinkCreateWithCGDisplay … -6670` in a windowless session) | reproduced independently; skipped with a printed reason when their inputs are absent, never silently green |
| U7 | true end-to-end (a live DSH session with a model reading snapshots) | not verified here; out of scope for this tree |
| U8 | redaction granularity inside a merged line | any secret shape in a line makes the whole line's name `<redacted>`; members that look secret-shaped are excluded from runs. Residual: a *parent's own* name containing a key — which the pre-sweep path redacted identically |
| U9 | the measure harness launches Chromium like the client E2E (headless, pipe, temp profile, `data:` only) | it measures the sweep algorithm's cost and benefit, **not** the production setgid/firewall launch chain |
| U10 | `difference` cannot drive delivery | `deltaDelivery` stays `false` until element identity is stable across snapshots (frozen rods `a09` / `b01` / `b02` are the prerequisite) |
| U11 | the accounting identity in one rod covers member-visible-but-not-dropped shapes only | upgrading it to a full ledger including `dropped.{hidden,geometry}` needs an agreed count for re-expanded members — a contract extension, not a defect fix |

---

## §7 Decisions a maintainer still owns

- **A. Should difference lines actually reduce what is sent?** Requires stable cross-snapshot identity
  first. Recommended order: stable identity → actionable diff → only then "return nothing when unchanged".
- **B. Stage 7 (links → markdown text).** The only stage that *adds* information (URLs on screen) and the
  only one that moves an action handle. Either keep the link node and put the URL in its name (no handle
  drift; URLs must then pass the credential/private-address scrubbing), or degrade to `staticText`.
- **C. Should the byte gate become the default verdict source?** `differenceGate:'shadow'` exists to
  collect the comparison without changing behavior. Flipping the default is a deliberate act, not a
  cleanup.
- **D. Should stage 3 also delete nameless *non-disabled* elements?** Upstream cuts a wider class; this
  tree does not, because a nameless button is usually identifiable only from attributes that arrive later.
- **E. `.replaced` restart depth is capped at 8** (upstream recurses unbounded). Keeping the cap and
  reporting `replacedRestarts` is recommended: on a malformed tree "always restarting" is far more
  expensive than "flattening less".

---

## §8 Reproduce every number

```bash
cd packages/agent-browser
node scripts/measure-snapshot-sweep.mjs                      # the §5 table
node --test packages/host/test/swift-reduction.test.mjs       # sweep stages, reverse samples, safety surface
node --test packages/host/test/swift-port-fixes-20261214.test.mjs
node --test packages/host/test/f2p/e0*.f2p.mjs                # byte gate / delta delivery / Config surface
npm --prefix packages/tools test
npm --prefix packages/host test
npm --prefix packages/client test                             # skips E2E with a reason when inputs are absent
node scripts/verify-security-patches.mjs                      # 13-item release invariant check incl. the frozen red set
npm run build && npm run check
```
