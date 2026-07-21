# ghl-campaign-optimizer (Node)

Daily AI optimizer for GoHighLevel (GHL) email campaigns. Each run reads a campaign's
performance stats, asks Claude to propose changes toward a stated goal (opens, clicks,
replies, conversions, or revenue), filters those proposals through guardrails, and — only
with `--apply` — writes the approved changes to GHL. Proposed changes are tracked as
experiments (with a holdout slice) so later runs can tell whether a change actually helped
before proposing more like it. Durable wins get distilled into `knowledge/campaign-insights/`.

## Why this shape

GHL's Update Email Campaign API (`PATCH /emails/locations/:locationId/campaigns/emails/:campaignId`)
only edits a **draft** campaign — once a campaign has sent, it's immutable. So this app
doesn't rewrite history: it reads how prior/recurring sends performed and tunes the **next**
scheduled send (subject, preheader, send time, segment, or a content block) before it goes
out. `src/guardrails.js` refuses to touch a campaign that's already sent.

## Safety model — read this before `--apply`

- **Dry-run by default.** Every run analyzes and writes a report (`output/<date>/report.md` +
  `decision.json`). Nothing is written to GHL unless you pass `--apply`.
- **`--apply` is bounded**, per campaign, by `config.json` guardrails: max changes/day,
  an allowlist of change types, quiet hours for reschedules, a minimum sample size (skip
  optimizing tiny audiences), and a holdout percentage (some proposed changes are recorded
  as experiments but deliberately withheld, so later runs can compare "changed" vs
  "unchanged" outcomes instead of just "before" vs "after").
- **`--check`** verifies your token, lists campaigns, and prints a sample stats response —
  no AI call, no writes. Run this first after configuring `.env`.

## Quickstart

```sh
node scripts/hub.mjs install ghl-campaign-optimizer
cp projects/ghl-campaign-optimizer/.env.example projects/ghl-campaign-optimizer/.env
# fill in GHL_API_TOKEN, GHL_LOCATION_ID, ANTHROPIC_API_KEY
cp projects/ghl-campaign-optimizer/config.example.json projects/ghl-campaign-optimizer/config.json
# fill in real campaign IDs and goals

# 1. Verify connectivity — no AI, no writes
node scripts/hub.mjs run ghl-campaign-optimizer -- --check

# 2. Dry run — see what the AI would propose
node scripts/hub.mjs run ghl-campaign-optimizer -- --campaign <id>

# 3. Guarded apply — actually write approved changes to GHL
node scripts/hub.mjs run ghl-campaign-optimizer -- --apply --campaign <id>

# Run all campaigns in config.json
node scripts/hub.mjs run ghl-campaign-optimizer -- --apply
```

## CLI flags

| Flag | Effect |
| --- | --- |
| `--check` | Verify token + list campaigns + fetch stats. No AI, no writes. |
| `--campaign <id>` | Target one campaign (default: every campaign in `config.json`). |
| `--goal <metric>` | Override the configured goal for this run (`opens\|clicks\|replies\|conversions\|revenue`). |
| `--apply` | Actually write guardrail-approved changes to GHL (default: dry-run). |
| `--date <YYYY-MM-DD>` | Override the run date (affects the "applied today" cap and output folder). |
| `--out <dir>` | Override the output directory. |

## Auth

Uses a GHL **Private Integration Token** for a single location — set `GHL_API_TOKEN` and
`GHL_LOCATION_ID` in `.env`. Simpler than the OAuth marketplace-app flow, appropriate for an
internal single-location tool. See `.env.example` for the full variable list, including
`GHL_API_VERSION` — confirm that value against the live docs before your first `--apply`
(see "Open item" below).

## Daily cadence

This is a single-run CLI, not a daemon — one cycle per invocation, matching the hub's
"do one thing" convention. Schedule it externally (cron, or the repo's `/schedule` skill)
against:

```sh
node scripts/hub.mjs run ghl-campaign-optimizer -- --apply
```

## How a cycle works (`src/`)

| Module | Responsibility |
| --- | --- |
| `config.js` | Loads/validates `config.json` — which campaigns, their goals, and resolved guardrails. |
| `ghl.js` | GHL REST client (native `fetch`): list/get campaigns, get stats, update, schedule. |
| `optimizer.js` | Calls Claude (`claude-opus-4-8`, structured JSON output, prompt-cached strategy block) to propose 0-3 changes per campaign. |
| `guardrails.js` | Pure filters: already-sent refusal, allowlist, daily cap, quiet hours. |
| `experiments.js` | Assigns proposed changes to experiment slots (variant vs. holdout), blocks concurrent same-type experiments per campaign, evaluates prior experiments against fresh stats. |
| `state.js` | Durable JSON ledger (`state/optimizer-state.json`, gitignored): run log, applied changes, experiment ledger, metric history. |
| `report.js` | Renders the per-run Markdown report. |
| `index.js` | Orchestrates the above into one cycle; the CLI entry point. |

## Outputs

- `output/<date>/report.md` + `decision.json` — gitignored, per-run.
- `state/optimizer-state.json` — gitignored, durable ledger the next run reads.

## Outputs → knowledge

Raw run output stays in `output/`. Durable, cross-campaign learnings (winning subject-line
patterns, best send windows, segment responses, offer-in-email learnings) belong in
`knowledge/campaign-insights/` as Markdown — see `knowledge/README.md`. This app does not
write there automatically; distill by hand after reviewing experiment outcomes in the
report.

## Configuration

- `.env` (gitignored, from `.env.example`): `GHL_API_TOKEN`, `GHL_LOCATION_ID`,
  `GHL_BASE_URL`, `GHL_API_VERSION`, `ANTHROPIC_API_KEY`.
- `config.json` (gitignored, from `config.example.json`): per-deployment — which campaigns
  to optimize, their goals, and guardrail overrides. Defaults live under `defaults.guardrails`.

## Open item — confirm before trusting `--apply`

GHL's emails-campaign API docs render as a client-side app that didn't yield full
request/response field schemas at scaffold time. `ghl.js` intentionally maps only the
fields this app uses and keeps `.raw` on every response so you can inspect real payloads
via `--check` and `output/<date>/decision.json`. Before your first `--apply`, confirm
against the live docs (https://marketplace.gohighlevel.com/docs/ghl/emails/update-email-campaign/):

- The `GHL_API_VERSION` header value.
- The exact field names in the update-campaign request body (`src/index.js`'s
  `applyChangeToGhl` assumes `subject` / `preheader` / `contentBlocks`).
- The exact field names in the stats response (`src/index.js`'s `normalizeStats` checks
  several likely variants defensively, but verify against a real response).
