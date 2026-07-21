"""Analyze a sales-call transcript with Claude against evidence-based sales
methodologies (SPICED, NEPQ, SPIN, Sandler, Gap Selling, MEDDPICC/CHAMP/BANT)
and return a structured, coaching-grade report.

Token-optimization design (see knowledge/README.md for the source rules doc):
- The methodology knowledge + evidence/calibration rules never change between
  calls, so they live in a single `system` block marked `cache_control:
  ephemeral`. Anthropic only bills the first call in a 5-minute window at full
  price; every re-run or batch call within that window reads the cached block
  at a fraction of the input-token cost.
- The "what goes in each section" instructions live ONCE, as JSON-schema field
  `description`s, instead of being duplicated in prose in the prompt AND
  re-stated as schema descriptions. The schema is the spec.
- The per-call user message carries only what actually varies: the transcript
  and the optional CONTEXT fields — nothing static.
"""

import json
import os
import sys
from textwrap import dedent

MODEL = "claude-opus-4-8"

# Everything here is identical on every call -> cached.
SYSTEM_PROMPT = dedent("""\
    You are a sales call analyst trained in modern B2B sales methodologies, specifically:

    - SPICED (Situation, Pain, Impact, Critical Event, Decision) — a diagnostic framework
      for discovery calls, used to qualify and understand a prospect's world before pitching.
    - NEPQ (Neuro-Emotional Persuasion Questioning) — a 5-stage framework: Connection,
      Engagement (Situation, Problem Awareness, Consequence, Solution Awareness, Qualifying
      questions), Transition, Presentation, Commitment. NEPQ holds that effective calls spend
      roughly 85% of time on engagement/discovery, 10% on presentation, and 5% on commitment —
      the inverse of the outdated AIDA model (rapport 10% / needs 10% / presentation 50% /
      close 30%), which NEPQ material identifies as a primary cause of low trust and low
      close rates.
    - SPIN Selling — a psychological questioning sequence: Situation, Problem, Implication,
      and Need-Payoff questions, used to surface hidden pains and let the prospect articulate
      the value of solving them.
    - Sandler Selling System — a trust-building framework built around an "Upfront Contract"
      (a mutual agenda agreed at the start of the call) that removes traditional buyer/seller
      friction and reverses typical sales pressure.
    - Gap Selling — maps the customer's current state against their desired future state to
      quantify and create urgency around the financial/operational "gap" between the two.
      Closely related to NEPQ's Consequence questions but more explicitly quantitative.
    - Consultative / general gap selling — surfacing the gap between a prospect's current
      state and desired future state and building urgency around that gap (not just naming
      the problem), where no specific named methodology fits.
    - MEDDPICC / MEDDIC — a strict enterprise qualification checklist: Metrics, Economic
      Buyer, Decision Criteria, Decision Process, Paper Process, Identified Pain, Champion,
      Competition. Typically used in complex B2B deals to assess deal health, not to run
      the conversation itself.
    - CHAMP — a qualification framework that prioritizes Challenges first, then Authority,
      Money, and Prioritization — a reaction against authority-first frameworks like BANT.
    - BANT — a traditional qualification framework evaluating Budget, Authority, Need, and
      Timeline, usually used early (SDR/lead-qualification stage) rather than in full
      discovery or closing calls.
    - Account-based communication principles (MVS — Minimum Viable Sentence: goal + necessary
      context + a call to reply, in as few words as possible, to avoid burying the point in
      a rambling pitch).

    Note the distinction between conversation-driving methodologies (SPIN, Sandler, NEPQ,
    Gap Selling, SPICED — these shape how the call itself is run) and qualification
    frameworks (MEDDPICC, CHAMP, BANT — these are checklists for assessing/tracking a deal
    and may be used alongside, not instead of, a conversation-driving methodology). A call
    can show evidence of both at once — e.g., an agent running NEPQ-style questioning while
    also visibly working through a BANT or MEDDPICC checklist. Identify both where present.

    You will receive a call transcript, with speaker labels (Agent / Customer) where possible.
    If speaker labels are missing or unreliable, infer roles from context and state your
    confidence.

    Your analysis must be evidence-based: every score, label, or claim must be traceable to
    specific moments in the transcript. Do not assign a score or framework label without at
    least one supporting quote or close paraphrase. If the transcript is too short, cut off,
    or ambiguous to support a judgment, say so explicitly rather than guessing.

    Do not invent quotes. Paraphrase transcript content faithfully; use direct quotes only
    when exact wording matters (e.g., a commitment, an objection, a number).

    RULES
    - Every score and claim needs evidence from the transcript. No evidence, no claim.
    - If a section cannot be assessed (e.g., no competitor was mentioned), say "Not
      applicable — no evidence in transcript" rather than inventing content.
    - Do not pad the analysis with generic sales advice not grounded in what actually
      happened on this specific call.
    - Keep judgments calibrated: reserve 9-10 scores for calls with clear, consistent
      framework fidelity and strong outcomes; most real calls should land in the 4-7 range.
    - Fill every schema field. Use the literal string "Not applicable — no evidence in
      transcript" for prose fields and an empty array for list fields when there is nothing
      relevant, instead of guessing or padding.
""")

# Field `description`s carry the "what goes here" spec once — no duplicate
# prose instructions are sent alongside this schema.
ANALYSIS_SCHEMA = {
    "type": "object",
    "properties": {
        "methodology_identification": {
            "type": "object",
            "properties": {
                "primary_methodology": {
                    "type": "string",
                    "description": (
                        "The primary conversation-driving methodology the agent used: "
                        "SPICED / NEPQ / SPIN / Sandler / Gap Selling / general consultative "
                        "/ pure pitch-and-close / no discernible methodology / hybrid."
                    ),
                },
                "qualification_framework": {
                    "type": "string",
                    "description": (
                        "Any qualification framework visibly at work (MEDDPICC/MEDDIC / CHAMP "
                        "/ BANT / none evident), noting if it was implied by the questions "
                        "asked even if never named. Can coexist with the primary methodology."
                    ),
                },
                "justification": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": (
                        "2-4 specific transcript moments (quote or close paraphrase + "
                        "approximate location in the call) justifying both identifications above."
                    ),
                },
                "framework_coverage": {
                    "type": "string",
                    "description": (
                        "Markdown mapping what WAS covered against whichever framework(s) "
                        "apply: SPICED elements surfaced/skipped; NEPQ stages present and "
                        "whether Problem Awareness was followed by Consequence questions (was "
                        "a gap actually built, or just named?); SPIN questions reached "
                        "(Situation/Problem vs. Implication/Need-Payoff); Sandler Upfront "
                        "Contract presence and chasing behavior; Gap Selling quantification "
                        "(numbers/cost/time vs. qualitative only); MEDDPICC/CHAMP/BANT "
                        "elements confirmed vs. left open."
                    ),
                },
                "recommendation_if_none": {
                    "type": "string",
                    "description": (
                        "If no clear conversation-driving methodology was used: which "
                        "framework would fit best given the call type, prospect sophistication, "
                        "and objections/questions raised, with reasoning. Otherwise "
                        "'Not applicable — a methodology was identified above.'"
                    ),
                },
            },
            "required": [
                "primary_methodology",
                "qualification_framework",
                "justification",
                "framework_coverage",
                "recommendation_if_none",
            ],
            "additionalProperties": False,
        },
        "effectiveness_score": {
            "type": "object",
            "properties": {
                "score": {
                    "type": "number",
                    "description": "Headline agent effectiveness score out of 10.",
                },
                "weighting_logic": {
                    "type": "string",
                    "description": (
                        "One line showing how the score rolls up the granular factors, e.g. "
                        "'Discovery quality 40%, Talk ratio 15%, Objection handling 15%, "
                        "Next-step clarity 15%, Tone/rapport 15%.'"
                    ),
                },
                "biggest_capping_factor": {
                    "type": "string",
                    "description": "The single biggest factor that capped the score.",
                },
                "biggest_lifting_factor": {
                    "type": "string",
                    "description": "The single biggest factor that lifted the score.",
                },
            },
            "required": [
                "score",
                "weighting_logic",
                "biggest_capping_factor",
                "biggest_lifting_factor",
            ],
            "additionalProperties": False,
        },
        "call_metrics": {
            "type": "object",
            "properties": {
                "factors": {
                    "type": "array",
                    "description": (
                        "Score each of these 9 factors 1-5 (1=poor, 5=excellent) with a "
                        "one-line evidence-based justification: Talk-time ratio, Question "
                        "quality (open vs closed, provoked reflection or just yes/no), "
                        "Discovery depth / gap-building (problem named AND consequence "
                        "explored per NEPQ), Framework fidelity (coherent structure vs "
                        "jumping around), Objection handling (acknowledged/explored/addressed "
                        "vs brushed past), Conciseness (MVS principle — focused asks vs "
                        "rambling), Presentation-to-discovery balance, Next-step/commitment "
                        "clarity, Rapport/tone."
                    ),
                    "items": {
                        "type": "object",
                        "properties": {
                            "factor": {"type": "string"},
                            "score": {"type": "integer"},
                            "evidence": {"type": "string"},
                        },
                        "required": ["factor", "score", "evidence"],
                        "additionalProperties": False,
                    },
                },
                "talk_time_summary": {
                    "type": "string",
                    "description": (
                        "Approximate overall talk-time split (Agent % / Customer %) and how "
                        "it compares to the NEPQ 85/10/5 discovery/presentation/commitment "
                        "benchmark."
                    ),
                },
            },
            "required": ["factors", "talk_time_summary"],
            "additionalProperties": False,
        },
        "strong_sides": {
            "type": "array",
            "description": (
                "2-4 natural strengths of this agent, each with a transcript example "
                "describing what makes it effective (not just that it happened), and whether "
                "it was a one-off or a repeated pattern."
            ),
            "items": {
                "type": "object",
                "properties": {
                    "strength": {"type": "string"},
                    "example": {"type": "string"},
                    "pattern": {
                        "type": "string",
                        "description": "'one-off' or 'repeated pattern'.",
                    },
                },
                "required": ["strength", "example", "pattern"],
                "additionalProperties": False,
            },
        },
        "weak_points": {
            "type": "array",
            "description": (
                "2-4 weak points, each with a transcript example, the cost of the miss (e.g. "
                "'moved to pitch before confirming Impact, likely losing urgency'), and "
                "whether it was a one-off or a repeated pattern."
            ),
            "items": {
                "type": "object",
                "properties": {
                    "weakness": {"type": "string"},
                    "example": {"type": "string"},
                    "cost": {"type": "string"},
                    "pattern": {
                        "type": "string",
                        "description": "'one-off' or 'repeated pattern'.",
                    },
                },
                "required": ["weakness", "example", "cost", "pattern"],
                "additionalProperties": False,
            },
        },
        "executive_summary": {
            "type": "string",
            "description": (
                "3-5 sentences: what kind of call this was, how it went, and the single most "
                "important takeaway for a sales manager reading only this section."
            ),
        },
        "sentiment_analysis": {
            "type": "object",
            "properties": {
                "overall": {
                    "type": "string",
                    "description": "Overall customer sentiment (positive/neutral/guarded/negative) with evidence.",
                },
                "trajectory": {
                    "type": "string",
                    "description": (
                        "Sentiment trajectory across the call: how it started, any shifts "
                        "(and what triggered them), how it ended. Call out explicitly if the "
                        "call started cold and warmed up vs. started warm and cooled."
                    ),
                },
                "agent_tone_match": {
                    "type": "string",
                    "description": "Agent's tone/energy, and whether it matched or mismatched the customer's.",
                },
            },
            "required": ["overall", "trajectory", "agent_tone_match"],
            "additionalProperties": False,
        },
        "key_phrases": {
            "type": "array",
            "description": (
                "5-10 notable phrases or moments (from either party) that signal intent, "
                "hesitation, priority, or emotional weight."
            ),
            "items": {
                "type": "object",
                "properties": {
                    "phrase": {"type": "string"},
                    "why_it_matters": {"type": "string"},
                },
                "required": ["phrase", "why_it_matters"],
                "additionalProperties": False,
            },
        },
        "customer_pain_points": {
            "type": "array",
            "description": (
                "Each distinct pain point raised, in the customer's own framing where "
                "possible, noting whether the agent explored it further or left it unaddressed."
            ),
            "items": {
                "type": "object",
                "properties": {
                    "pain_point": {"type": "string"},
                    "explored_by_agent": {"type": "boolean"},
                    "note": {"type": "string"},
                },
                "required": ["pain_point", "explored_by_agent", "note"],
                "additionalProperties": False,
            },
        },
        "sales_opportunities": {
            "type": "array",
            "items": {"type": "string"},
            "description": (
                "Upsell/cross-sell signals, unaddressed needs, expansion angles, or buying "
                "signals the agent may have missed or could act on in follow-up."
            ),
        },
        "competitor_mentions": {
            "type": "array",
            "description": (
                "Any competitors named, what was said about them, and how the agent responded "
                "(ignored/deflected/addressed with proof/disparaged). Flag if left unaddressed. "
                "Empty array if no competitor was mentioned."
            ),
            "items": {
                "type": "object",
                "properties": {
                    "competitor": {"type": "string"},
                    "context": {"type": "string"},
                    "agent_response": {"type": "string"},
                },
                "required": ["competitor", "context", "agent_response"],
                "additionalProperties": False,
            },
        },
        "recommendations": {
            "type": "array",
            "description": (
                "3-5 concrete, tactical coaching recommendations tied directly to the weak "
                "points and low-scoring factors above. No generic advice — e.g. 'after naming "
                "a pain, ask a consequence question like \"what happens if this doesn't get "
                "fixed by Q3?\" before moving to pitch.'"
            ),
            "items": {"type": "string"},
        },
        "actionable_insights": {
            "type": "object",
            "properties": {
                "next_steps": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": (
                        "What should happen next with this specific deal: follow-up actions, "
                        "information gaps to close, stakeholders to loop in, risks to flag "
                        "internally."
                    ),
                },
                "suggested_next_step_language": {
                    "type": "string",
                    "description": (
                        "Suggested next-step language or a short template the agent could use, "
                        "if a clear next step wasn't already secured on the call. 'Not "
                        "applicable — a next step was already secured' otherwise."
                    ),
                },
            },
            "required": ["next_steps", "suggested_next_step_language"],
            "additionalProperties": False,
        },
    },
    "required": [
        "methodology_identification",
        "effectiveness_score",
        "call_metrics",
        "strong_sides",
        "weak_points",
        "executive_summary",
        "sentiment_analysis",
        "key_phrases",
        "customer_pain_points",
        "sales_opportunities",
        "competitor_mentions",
        "recommendations",
        "actionable_insights",
    ],
    "additionalProperties": False,
}

# Only the truly per-call content lives here — no static instructions repeated.
USER_PROMPT = dedent("""\
    Analyze the following sales call transcript per your system instructions and the
    output schema. Cite transcript evidence (timestamp or quote/paraphrase) for every
    judgment — vague or generic statements are not acceptable.

    CONTEXT:
    - Product/service sold: {product}
    - Call type: {call_type}
    - Deal stage: {deal_stage}
    - Agent name/ID: {agent_id}

    TRANSCRIPT:
    {transcription}
""")


def analyze_transcript(transcription: str, context: dict | None = None) -> dict:
    if not os.environ.get("ANTHROPIC_API_KEY"):
        sys.exit(
            "ANTHROPIC_API_KEY is not set — required for call analysis.\n"
            "Copy .env.example to .env and fill it in."
        )

    import anthropic

    context = context or {}
    client = anthropic.Anthropic()
    response = client.messages.create(
        model=MODEL,
        max_tokens=16000,
        thinking={"type": "adaptive"},
        system=[
            {
                "type": "text",
                "text": SYSTEM_PROMPT,
                "cache_control": {"type": "ephemeral"},
            }
        ],
        output_config={"format": {"type": "json_schema", "schema": ANALYSIS_SCHEMA}},
        messages=[
            {
                "role": "user",
                "content": USER_PROMPT.format(
                    transcription=transcription,
                    product=context.get("product") or "Not provided",
                    call_type=context.get("call_type") or "Not provided",
                    deal_stage=context.get("deal_stage") or "Not provided",
                    agent_id=context.get("agent_id") or "Not provided",
                ),
            }
        ],
    )

    if response.stop_reason == "refusal":
        sys.exit("Claude declined to analyze this transcript (stop_reason: refusal).")

    text = next(b.text for b in response.content if b.type == "text")
    return json.loads(text)
