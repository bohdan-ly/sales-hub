#!/usr/bin/env python3
"""Sales Call Analyzer — transcribe a call (or take a transcript) and produce a Claude report.

Usage:
    node scripts/hub.mjs run sales-call-analyzer -- <input-file> [--out <dir>]

<input-file> is either an audio file (.mp3/.wav/.m4a/...) transcribed via Gemini,
or a .txt/.md transcript used as-is. Results land in output/<name>-<date>/.
"""

import argparse
import datetime
import json
import sys
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(APP_DIR / "src"))

from analyze import analyze_transcript  # noqa: E402
from transcribe import is_audio_file, render_transcript, transcribe_audio  # noqa: E402

TEXT_EXTENSIONS = {".txt", ".md"}


def load_env() -> None:
    """Load app-local .env if present (no dependency needed)."""
    import os

    env_file = APP_DIR / ".env"
    if not env_file.exists():
        return
    for line in env_file.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        os.environ.setdefault(key.strip(), value.strip())


def render_report_md(analysis: dict, source_name: str) -> str:
    def bullets(items: list) -> str:
        return "\n".join(f"- {item}" for item in items) if items else "- Not applicable — no evidence in transcript"

    mi = analysis["methodology_identification"]
    es = analysis["effectiveness_score"]
    cm = analysis["call_metrics"]
    sentiment = analysis["sentiment_analysis"]
    ai = analysis["actionable_insights"]

    factor_rows = "\n".join(
        f"| {f['factor']} | {f['score']}/5 | {f['evidence']} |" for f in cm["factors"]
    ) or "| Not applicable | - | - |"

    strong_rows = "\n".join(
        f"- **{s['strength']}** ({s['pattern']}) — {s['example']}"
        for s in analysis["strong_sides"]
    ) or "- Not applicable — no evidence in transcript"

    weak_rows = "\n".join(
        f"- **{w['weakness']}** ({w['pattern']}) — {w['example']}. Cost: {w['cost']}"
        for w in analysis["weak_points"]
    ) or "- Not applicable — no evidence in transcript"

    key_phrase_rows = "\n".join(
        f"- \"{p['phrase']}\" — {p['why_it_matters']}" for p in analysis["key_phrases"]
    ) or "- Not applicable — no evidence in transcript"

    pain_rows = "\n".join(
        f"- {p['pain_point']} ({'explored' if p['explored_by_agent'] else 'left unaddressed'}) — {p['note']}"
        for p in analysis["customer_pain_points"]
    ) or "- Not applicable — no evidence in transcript"

    competitor_rows = "\n".join(
        f"- **{c['competitor']}** — {c['context']} (agent response: {c['agent_response']})"
        for c in analysis["competitor_mentions"]
    ) or "- Not applicable — no evidence in transcript"

    next_steps = "\n".join(f"- {s}" for s in ai["next_steps"]) or "- Not applicable — no evidence in transcript"

    return f"""# Sales Call Report — {source_name}

Generated: {datetime.date.today().isoformat()}

## 1. Methodology Identification
- **Primary methodology:** {mi['primary_methodology']}
- **Qualification framework:** {mi['qualification_framework']}

**Justification:**
{bullets(mi['justification'])}

**Framework coverage:**
{mi['framework_coverage']}

**If no methodology was used:** {mi['recommendation_if_none']}

## 2. Agent Effectiveness Score: {es['score']}/10
- **Weighting logic:** {es['weighting_logic']}
- **Biggest capping factor:** {es['biggest_capping_factor']}
- **Biggest lifting factor:** {es['biggest_lifting_factor']}

## 3. Call Metrics & Granular Scoring

| Factor | Score | Evidence |
| --- | --- | --- |
{factor_rows}

**Talk-time summary:** {cm['talk_time_summary']}

## 4. Strong Sides & Weak Points

**Strengths:**
{strong_rows}

**Weaknesses:**
{weak_rows}

## 5. Executive Summary
{analysis["executive_summary"]}

## 6. Sentiment Analysis
- **Overall:** {sentiment['overall']}
- **Trajectory:** {sentiment['trajectory']}
- **Agent tone match:** {sentiment['agent_tone_match']}

## 7. Key Phrases
{key_phrase_rows}

## 8. Customer Pain Points
{pain_rows}

## 9. Sales Opportunities
{bullets(analysis["sales_opportunities"])}

## 10. Competitor Mentions
{competitor_rows}

## 11. Recommendations
{bullets(analysis["recommendations"])}

## 12. Actionable Insights (Next Steps)
{next_steps}

**Suggested next-step language:** {ai['suggested_next_step_language']}
"""


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Analyze a sales call (audio or transcript).")
    parser.add_argument("input", help="Audio file (.mp3/.wav/...) or transcript (.txt/.md)")
    parser.add_argument("--out", help="Output directory (default: output/<name>-<date>/)")
    parser.add_argument("--product", help="Product/service sold (optional context)")
    parser.add_argument(
        "--call-type",
        help="Call type: discovery / demo / negotiation / closing / renewal (optional context)",
    )
    parser.add_argument("--deal-stage", help="Deal stage (optional context)")
    parser.add_argument("--agent-id", help="Agent name/ID (optional context)")
    parser.add_argument(
        "-t",
        "--force-transcribe",
        action="store_true",
        help="Ignore an existing transcription draft and transcribe the audio again",
    )
    args = parser.parse_args(argv)

    input_path = Path(args.input).expanduser().resolve()
    if not input_path.exists():
        parser.error(f"input file not found: {input_path}")

    stamp = datetime.date.today().isoformat()
    out_dir = Path(args.out) if args.out else APP_DIR / "output" / f"{input_path.stem}-{stamp}"
    draft_path = out_dir / "transcript.txt"

    transcription = None
    if input_path.suffix.lower() in TEXT_EXTENSIONS:
        print(f"[sales-call-analyzer] using transcript: {input_path.name}")
        transcript = input_path.read_text()
    elif is_audio_file(input_path):
        if draft_path.exists() and not args.force_transcribe:
            print(f"[sales-call-analyzer] using existing transcription draft: {draft_path}")
            transcript = draft_path.read_text()
        else:
            print(f"[sales-call-analyzer] transcribing audio via Gemini: {input_path.name}")
            transcription = transcribe_audio(input_path)
            transcript = render_transcript(transcription)

            out_dir.mkdir(parents=True, exist_ok=True)
            draft_path.write_text(transcript)
            (out_dir / "transcription.json").write_text(transcription.model_dump_json(indent=2))
            print(f"[sales-call-analyzer] saved transcription draft: {draft_path}")
    else:
        parser.error(f"unsupported file type: {input_path.suffix} (expected audio or .txt/.md)")

    if not transcript.strip():
        sys.exit("Transcript is empty — nothing to analyze.")

    print("[sales-call-analyzer] analyzing with Claude...")
    context = {
        "product": args.product,
        "call_type": args.call_type,
        "deal_stage": args.deal_stage,
        "agent_id": args.agent_id,
    }
    analysis = analyze_transcript(transcript, context)

    out_dir.mkdir(parents=True, exist_ok=True)
    draft_path.write_text(transcript)
    (out_dir / "analysis.json").write_text(json.dumps(analysis, indent=2, ensure_ascii=False))
    (out_dir / "report.md").write_text(render_report_md(analysis, input_path.stem))

    print(f"[sales-call-analyzer] done. Results in {out_dir}")
    print("[sales-call-analyzer] distill durable insights into knowledge/call-insights/ (see knowledge/README.md)")
    return 0


if __name__ == "__main__":
    load_env()
    sys.exit(main(sys.argv[1:]))
