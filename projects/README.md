# Narrow Apps

Each directory here is a **narrow solution**: an isolated, single-purpose app (e.g. a call-transcript analyzer, a pitch-deck parser, an offer generator). Apps are fully independent — own dependencies, own lockfile/venv, no cross-app imports — and are discovered by the hub CLI through their `hub.json` manifest.

## Creating a new app

```sh
node scripts/hub.mjs create my-app --runtime node     # or --runtime python
```

This copies the matching template (`app-template/` or `app-template-python/`), renames it, and clears the template flag. Then:

1. Edit `projects/my-app/hub.json` — set a real one-line `description`.
2. Implement in `projects/my-app/src/`. Keep it single-purpose.
3. Document purpose + quickstart in `projects/my-app/README.md`, including where its distilled outputs land in `knowledge/`.
4. Verify: `node scripts/hub.mjs doctor` and `node scripts/hub.mjs run my-app`.

## Required app anatomy

```
projects/my-app/
├── hub.json        # registry manifest (name, runtime, entry, commands) — required
├── README.md       # purpose + quickstart — required
├── src/            # the app's code — required
├── .env.example    # committed; real .env is gitignored
└── package.json / pyproject.toml
```

The full `hub.json` schema is documented in the root [CLAUDE.md](../CLAUDE.md).
