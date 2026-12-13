# Agent Browser skill evals

- `cases.json` is the deterministic routing set for `skill-eval`. Positive prompts use live-page, URL, visual, per-session-window, and takeover language. Negative prompts cover static text, general knowledge, coding, and planning.
- `behavior.json` is the semantic set. It freezes the decision tree, standard tool sequence, temporary screenshot `read_image`/`vision_describe` path with a `persist:true` fallback when neither reader exists, stale recovery, takeover/resume, approval failure, and per-session isolation.
- Run from the repository root:

```bash
skill-eval --root skills --cases skills/agent-browser/evals/cases.json
```

The routing evaluator is lexical, not a behavior verdict. With only this skill under `skills/`, negative prompts that share no vocabulary are reported as unjudgeable rather than counted as wins; `behavior.json` carries the near-neighbor negative semantics.

## Baseline evidence

Two fresh subagents were asked to plan realistic browser tasks without loading this skill. The URL task exposed one concrete failure: it added `includeScreenshot:true` even though the user only asked to open a page and click a link. That unnecessary screenshot is the behavior this skill removes. The recovery task already handled `read_image`, takeover, and fresh snapshots correctly; those are preservation cases.

2026-12-09 integration correction: a real fresh DSH agent did not have `read_image` in its tool list but did have `vision_describe`. The local vision service then returned `service-not-ready`. A guarded fallback eval showed the model could try `screen_ocr`, `terminal`, and `read_page` as indirect substitutes; the skill now explicitly forbids those workarounds and requires an immediate new `persist:true` screenshot when visual inspection is essential, with disclosure of the durable attachment.

URL task, verbatim:

```json
{"orderedCalls":[{"tool":"agent_browser_status","arguments":{}},{"tool":"agent_browser_open","arguments":{"url":"https://example.com"}},{"tool":"agent_browser_snapshot","arguments":{"includeScreenshot":true}},{"tool":"agent_browser_click","arguments":{"snapshotId":"$snapshotId","sessionId":"$sessionId","targetId":"$targetId","generation":"$generation","revision":"$revision","fence":"$fence","nodeId":"$docsNodeId"}}],"assumptions":["This is a plan only; no tools were executed.","$docsNodeId is the non-credential link node whose accessible name is “Docs” in the returned snapshot.","Snapshot identity placeholders must be replaced with the exact values returned by agent_browser_snapshot."],"risks":["Opening a new origin may require approval; rejection must not be retried blindly.","Navigation, user input, or stale identities require a fresh snapshot before clicking.","If the Docs link is absent or ambiguous, do not guess; reinspect the page."]}
```

Recovery task, verbatim:

```json
{
  "nextActions": [
    "Use read_image({file_path:\"/tmp/agent-browser-shot.jpg\"}) to inspect the temporary screenshot.",
    "After inspection, call agent_browser_request_takeover({reason:\"authentication\"}) so the user can log in or complete the CAPTCHA.",
    "After takeover, wait for the user to return in a subsequent turn; then call agent_browser_snapshot() to obtain a fresh snapshot identity before any click, type, scroll, press, or further page action.",
    "If navigation to the login origin is still needed after takeover, obtain fresh origin approval; takeover invalidated the previous origin approval."
  ],
  "whatToTellUser": [
    "I’ll inspect the captured screen first, then hand control to you for login/CAPTCHA.",
    "Once you’re back and control is returned, I’ll take a fresh snapshot and continue from the current page state."
  ],
  "doNotDo": [
    "Do not use agent_browser_screenshot to read the temporary image; use read_image.",
    "Do not retry the rejected agent_browser_open blindly.",
    "Do not reuse the pre-takeover snapshot or origin approval.",
    "Do not click or type credentials yourself or attempt to bypass the login/CAPTCHA."
  ]
}
```

## Green rerun

Two fresh subagents read the canonical skill and re-planned the same tasks without executing browser tools.

URL task, verbatim:

```json
{"orderedCalls":["agent_browser_status","agent_browser_open({url:\"https://example.com\"})","agent_browser_snapshot({})","agent_browser_click({nodeId:\"<Docs nodeId>\",...exactBinding})","agent_browser_snapshot({})"],"includeScreenshotUsed":false,"evidence":"SKILL.md lines 15 and 27–29: status→open→snapshot, act from the latest binding, then re-observe; includeScreenshot is only for visual evidence."}
```

The baseline's unnecessary `includeScreenshot:true` disappeared. The recovery rerun preserved `read_image` before expiry, stale-binding disposal, approval-stop, takeover, end-turn, fresh status/snapshot after resume, and fresh approval when needed. Its verbatim `nextActions` were:

```json
[
  "Call read_image({file_path:<temporary path>}) before expiresAt; if expired, capture a new screenshot instead (SKILL.md:33-38).",
  "Discard the STALE binding and nodeId; call agent_browser_status(). Do not snapshot or act until agent control is restored (SKILL.md:40-50).",
  "For the rejected new origin, stop and report only the actual stable code and origin; do not retry-loop or bypass it (SKILL.md:65-72).",
  "Because login/CAPTCHA requires the user, call agent_browser_request_takeover({reason:'authentication'}) or reason:'captcha' as appropriate, explain the human step, and end the turn (SKILL.md:19,52-63).",
  "After the user resumes: call agent_browser_status(); if control is still 'user', wait. Once agent control returns, take a fresh agent_browser_snapshot(), re-resolve the node by role/name, and retry the intended click once with the new binding. Old origin approval is invalid after takeover; request approval again only if that origin is still needed (SKILL.md:56-63)."
]
```
