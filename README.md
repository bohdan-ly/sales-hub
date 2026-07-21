# Sales Hub

Centralized workspace for accumulating and growing sales knowledge over time: analyzing sales calls, pitch decks, offers, and client portraits. The hub is a collection of **narrow solutions** — small, isolated, single-purpose apps under `projects/` — plus a shared, git-versioned **knowledge base** under `knowledge/`.

## Layout

```
.
├── CLAUDE.md            # AI guardrails — read before changing anything
├── hub.config.json      # Hub-level configuration
├── scripts/hub.mjs      # App Registry/Router CLI
├── knowledge/           # Shared sales knowledge (Markdown) — the hub's long-term memory
└── projects/            # Narrow apps, one directory each, fully independent
    ├── app-template/            # Node.js boilerplate
    └── app-template-python/     # Python boilerplate
```

## Quickstart

The hub CLI is zero-dependency — plain Node.js (v20+):

```sh
node scripts/hub.mjs list            # discover apps (add --all to include templates)
node scripts/hub.mjs info <app>      # show an app's manifest and summary
node scripts/hub.mjs install <app>   # install an app's dependencies (or --all)
node scripts/hub.mjs run <app>       # run an app (args after -- go to the app)
node scripts/hub.mjs create <name> --runtime node|python   # scaffold a new app
node scripts/hub.mjs doctor          # validate all app manifests
```

## App lifecycle

1. **Create** — `node scripts/hub.mjs create my-app --runtime node`
2. **Build** — implement the narrow purpose inside `projects/my-app/src/`; keep it single-purpose
3. **Run** — `node scripts/hub.mjs run my-app`
4. **Distill** — write durable insights the app produces into `knowledge/` as Markdown; that folder is what grows over time, apps are just tools that feed it

## Rules of the hub

- Every app lives in `projects/<kebab-name>/` with a `hub.json` manifest, a `README.md`, and a `src/` directory. Discovery is filesystem-based — there is no central registry file to update.
- Apps are fully independent: own dependencies, own lockfile/venv, no cross-app imports. They share data only through `knowledge/` or explicit file I/O.
- Secrets go in per-app `.env` files (gitignored); commit `.env.example` instead.

## Onboarding index

- [CLAUDE.md](CLAUDE.md) — conventions and guardrails for AI-assisted changes
- [projects/README.md](projects/README.md) — what a narrow app is and how to add one
- [knowledge/README.md](knowledge/README.md) — knowledge-base taxonomy and contribution rules
