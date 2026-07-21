# sales-call-analyzer (Python)

Analyze sales calls: transcribe audio with Google Gemini (native multimodal audio — speaker labels, timestamps, sales-intent tags, and acoustic signals like hesitation and urgency heard directly from the audio), then produce a coaching-grade analysis report with Claude, scored against evidence-based sales methodologies — SPICED, NEPQ, SPIN, Sandler, Gap Selling, MEDDPICC/CHAMP/BANT.

Ported from `sales_call_analyzer_agent.ipynb` (repo root) without the LangChain/CrewAI overhead: one transcription call + one Claude call with a JSON schema.

## Quickstart

```sh
node scripts/hub.mjs install sales-call-analyzer
cp projects/sales-call-analyzer/.env.example projects/sales-call-analyzer/.env
# fill in GEMINI_API_KEY (audio only) and ANTHROPIC_API_KEY

node scripts/hub.mjs run sales-call-analyzer -- path/to/call.mp3
node scripts/hub.mjs run sales-call-analyzer -- path/to/transcript.txt

# optional call context sharpens methodology/qualification-framework identification
node scripts/hub.mjs run sales-call-analyzer -- path/to/call.mp3 \
  --product "DizArm CRM" --call-type discovery --deal-stage "post-demo" --agent-id "J. Smith"
```

## Inputs

- Audio: `.mp3 .wav .m4a .mp4 .mpeg .mpga .webm .flac .ogg` — transcribed via Gemini (`gemini-2.0-flash`), needs `GEMINI_API_KEY`. Uploaded through the Gemini File API (up to 2GB / ~9.5h of audio) and deleted from the cloud right after transcription.
- Transcript: `.txt` or `.md` — used as-is, no Gemini key needed.
- `--product`, `--call-type`, `--deal-stage`, `--agent-id` — all optional; passed to Claude as call context.
- Reuse on re-run: if draft_path already exists, it's read and used directly, skipping Gemini entirely.
- `-t` / `--force-transcribe` flag: bypasses the existing draft and re-transcribes.

## Analysis depth

`src/analyze.py` implements the full methodology-grading spec (see `sales_call_analysis_prompt.md` at the repo root): methodology + qualification-framework identification with transcript evidence, a weighted effectiveness score, 9-factor granular scoring, strengths/weaknesses with pattern-vs-one-off distinction, executive summary, sentiment trajectory, key phrases, pain points, sales opportunities, competitor handling, tactical recommendations, and next-deal actionable insights.

**Token design:** the methodology knowledge and evidence/calibration rules are static across every call, so they're sent as a single `system` block with `cache_control: ephemeral`. Re-running the analyzer (or batch-processing several calls) within Anthropic's 5-minute cache window reads that block at a fraction of the input-token cost instead of re-paying for ~700 words of framework definitions on every call. The "what goes in each section" spec lives once, as JSON-schema field descriptions, rather than being duplicated in prose.

## Outputs

Each run writes to `output/<input-name>-<date>/` (gitignored):

- `transcript.txt` — the transcript that was analyzed
- `transcription.json` — the structured Gemini transcription (segments, speakers, intent tags, acoustic notes; audio inputs only)
- `analysis.json` — the structured report (see schema in `src/analyze.py`)
- `report.md` — human-readable rendering, numbered to match the source spec's 12 sections

Override the destination with `--out <dir>`.

## Outputs → knowledge

Raw run output stays in this app's `output/`. Durable patterns (recurring objections, winning phrases, competitor themes) belong in `knowledge/call-insights/` as Markdown, one topic per file — see `knowledge/README.md`.

## Configuration

Copy `.env.example` to `.env` and fill in values. `.env` is gitignored and loaded automatically at startup. Analysis model: `claude-opus-4-8`.
