# Sales Hub — AI Guardrails

This repository is a centralized Sales Hub: a shared knowledge base (`knowledge/`) plus isolated single-purpose apps ("narrow solutions") under `projects/`. Follow these rules in every session.

## Structure rules

- Narrow apps live ONLY in `projects/<kebab-case-name>/`. Never put app code at the repo root or inside another app.
- Every app MUST contain:
  - `hub.json` — the registry manifest (schema below)
  - `README.md` — purpose, quickstart, where its outputs land in `knowledge/`
  - `src/` — the app's code
- Do not create or maintain any central list of apps. The hub CLI (`scripts/hub.mjs`) discovers apps by scanning `projects/*/hub.json` at runtime.
- Root-level shared resources (`scripts/`, `knowledge/`, config files) change rarely; prefer changing an app over changing the hub.

## Adding a new app

1. Run `node scripts/hub.mjs create <name> --runtime node|python` (copies the matching template).
2. Implement inside `projects/<name>/src/`. Keep the app single-purpose — if it needs a second purpose, create a second app.
3. Update the app's `hub.json` description and its `README.md`.
4. Verify: `node scripts/hub.mjs doctor` must pass, and `node scripts/hub.mjs run <name>` must work.

## `hub.json` schema

```json
{
  "name": "<must equal directory name>",
  "description": "One-line purpose",
  "runtime": "node | python",
  "entry": "src/index.js | src/main.py",
  "template": false,
  "commands": {
    "install": "shell command to install deps",
    "start": "shell command to run the app",
    "test": "shell command to run tests (optional)"
  },
  "tags": []
}
```

`name`, `description`, `runtime`, `entry`, and `commands.start` are required. `template: true` marks boilerplate that `list`/`run` skip.

## Isolation rules

- Apps are fully independent: each has its own dependencies (own `package.json`/lockfile or `pyproject.toml`/venv). Never hoist dependencies to the root; the root has no `package.json` by design.
- No cross-app imports, ever. Apps exchange data only through `knowledge/` (Markdown) or explicit file I/O paths passed as arguments.
- Do not add a shared code library unless the user explicitly asks for one.

## Knowledge base

- `knowledge/` is the hub's long-term memory. Apps are tools; distilled insights (call patterns, objection handling, client portraits, offer learnings) belong in `knowledge/` as Markdown, organized per `knowledge/README.md`.
- Prefer appending/refining knowledge files over deleting them; knowledge should grow over time.

## Secrets

- Never hardcode tokens or API keys in any committed file (including `.claude/settings.json`). Use per-app `.env` files (gitignored) and commit a matching `.env.example`.
- Local-only Claude settings go in `.claude/settings.local.json` (gitignored).
