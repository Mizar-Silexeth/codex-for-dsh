# Agent Browser skill

The canonical model-invocable skill is [`skills/agent-browser/SKILL.md`](../skills/agent-browser/SKILL.md). Its description is the routing pointer for live pages, URLs, visual verification, per-Session browser interaction, screenshots, and user takeover. The body carries the decision tree and the operational recovery rules; this file is the human-facing index, not a second copy.

The Tools plugin registers the skill through `ctx.skills.register` when the skills service exists and skips registration safely when it does not. The package must include `skills/agent-browser/` so the canonical file ships with the bundle.

## Evals

- Routing: [`skills/agent-browser/evals/cases.json`](../skills/agent-browser/evals/cases.json)
- Behavior: [`skills/agent-browser/evals/behavior.json`](../skills/agent-browser/evals/behavior.json)
- Baseline and runner notes: [`skills/agent-browser/evals/README.md`](../skills/agent-browser/evals/README.md)

Run from the repository root:

```bash
skill-eval --root skills --cases skills/agent-browser/evals/cases.json
```

A clean routing run proves discoverability and description budget only. It does not prove that a model follows the stale-snapshot, screenshot-lifetime, takeover, or approval branches; those require the behavior scenarios and a fresh-model rerun.
