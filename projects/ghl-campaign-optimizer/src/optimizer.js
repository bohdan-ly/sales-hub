/**
 * AI decision engine: given a campaign's goal, current stats, and recent
 * experiment outcomes, ask Claude for a bounded list of proposed changes.
 *
 * Token-optimization design (mirrors projects/sales-call-analyzer/src/analyze.py):
 * - The optimization strategy + change-type catalog + guardrail contract never
 *   change between runs, so they live in a single `system` block marked
 *   `cache_control: { type: "ephemeral" }`. Re-running across campaigns in the
 *   same cycle (or re-running within the 5-minute cache window) reads the
 *   cached block at a fraction of the input-token cost instead of re-paying
 *   for the strategy prose on every campaign.
 * - The "what goes in each field" spec lives once, as JSON-schema `description`s,
 *   not duplicated in prose in the prompt.
 * - The per-campaign user message carries only what actually varies: goal,
 *   current stats, recent experiment outcomes, prior insights.
 */

import Anthropic from "@anthropic-ai/sdk";

const MODEL = "claude-opus-4-8";

// Static across every call -> cached.
const SYSTEM_PROMPT = `You are an email marketing optimization strategist working inside a guarded, \
semi-autonomous system that manages GoHighLevel (GHL) email campaigns. You do not have \
free rein: every change you propose is checked by a separate guardrail layer against a \
strict allowlist, daily caps, quiet hours, and a minimum-sample threshold before anything \
is ever sent to GHL. Because of that, propose the changes you believe are best — the \
guardrails will reject anything unsafe, so you do not need to hedge for safety, only for \
correctness and expected impact.

GHL's Update Email Campaign API can only edit a campaign that has not yet been sent \
(a draft or scheduled campaign) — you are optimizing the NEXT send of a recurring or \
upcoming campaign based on the performance of PRIOR sends, not editing history.

CHANGE TYPES you may propose (only propose types explicitly listed in the allowlist you \
are given in the user message):
- "subject": a new subject line
- "preheader": a new preheader/preview text
- "send_time": a new send date/time (ISO 8601, must be in the future)
- "segment": a change to the audience/segment targeting
- "content_block": a change to a specific content block within the email body

For every proposed change, you must give:
- change_type: one of the allowed types above
- payload: the concrete new value. For "subject" -> {"subject": "..."}. For "preheader" ->
  {"preheader": "..."}. For "send_time" -> {"sendAt": "<ISO 8601 datetime>"}. For "segment" ->
  {"segmentId": "..."} or {"filters": {...}} describing the new targeting. For
  "content_block" -> {"blockId": "...", "content": "..."}.
- rationale: 1-2 sentences citing the specific stat(s) that justify this change. No
  generic marketing advice — ground every rationale in the numbers you were given.
- expected_effect: a concrete, falsifiable prediction (e.g. "open rate +8-12%"), not a
  vague claim like "should improve engagement."
- confidence: "low" | "medium" | "high", calibrated — most proposals should be medium;
  reserve high for changes backed by a clear, repeated pattern in the campaign's own
  history or in prior experiment outcomes for this campaign.

RULES
- Only propose changes toward the stated goal metric. A change that would plausibly help
  a different metric at the goal metric's expense should not be proposed.
- Do not propose more changes than are useful. If the campaign's stats and history support
  zero confident changes this cycle, return an empty changes array — do not pad with
  low-conviction proposals just to have output.
- Weigh recent experiment outcomes heavily: if a similar change was already tried and
  lost, do not propose it again without a materially different angle, and say so in the
  rationale. If a change won, propose extending or reinforcing that pattern rather than
  re-inventing it.
- Never propose a "send_time" change without an ISO 8601 "sendAt" in the future.
- Keep rationale and expected_effect grounded only in the data provided. If the data is
  too thin to support a claim, do not make it.`;

const DECISION_SCHEMA = {
  type: "object",
  properties: {
    changes: {
      type: "array",
      description:
        "0-3 proposed changes for this campaign this cycle. Empty array if nothing confident to propose.",
      items: {
        type: "object",
        properties: {
          change_type: {
            type: "string",
            enum: ["subject", "preheader", "send_time", "segment", "content_block"],
          },
          payload: {
            type: "object",
            description: "The concrete new value for this change_type — see system instructions for the shape per type.",
            additionalProperties: true,
          },
          rationale: { type: "string" },
          expected_effect: { type: "string" },
          confidence: { type: "string", enum: ["low", "medium", "high"] },
        },
        required: ["change_type", "payload", "rationale", "expected_effect", "confidence"],
        additionalProperties: false,
      },
    },
    summary: {
      type: "string",
      description: "1-3 sentences: overall read on this campaign's performance and the thinking behind the proposals (or behind proposing nothing).",
    },
  },
  required: ["changes", "summary"],
  additionalProperties: false,
};

const USER_PROMPT_TEMPLATE = (ctx) => `Analyze this GHL email campaign and propose changes toward its goal, per your \
system instructions and the output schema.

CAMPAIGN: ${ctx.name} (id: ${ctx.campaignId})
GOAL METRIC: ${ctx.goal}
ALLOWED CHANGE TYPES: ${ctx.allowedChangeTypes.join(", ")}
CURRENT TIME: ${ctx.now}

CURRENT STATS SNAPSHOT:
${JSON.stringify(ctx.stats, null, 2)}

RECENT METRIC HISTORY (oldest to newest):
${JSON.stringify(ctx.metricHistory, null, 2)}

RECENT EXPERIMENT OUTCOMES ON THIS CAMPAIGN:
${ctx.experimentOutcomes.length ? ctx.experimentOutcomes.join("\n") : "None yet — this is an early cycle for this campaign."}

PRIOR DURABLE INSIGHTS (from knowledge/campaign-insights/, if any were supplied):
${ctx.priorInsights || "None supplied for this run."}
`;

/**
 * @param {object} ctx
 * @param {string} ctx.campaignId
 * @param {string} ctx.name
 * @param {string} ctx.goal
 * @param {string[]} ctx.allowedChangeTypes
 * @param {object} ctx.stats - current stats snapshot from ghl.js
 * @param {object[]} ctx.metricHistory - prior snapshots from state.js
 * @param {string[]} ctx.experimentOutcomes - human-readable outcome strings from experiments.js
 * @param {string} [ctx.priorInsights] - optional distilled knowledge to include
 * @returns {Promise<{changes: object[], summary: string}>}
 */
export async function decide(ctx) {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error(
      "ANTHROPIC_API_KEY is not set — required for the AI decision engine.\n" +
        "Copy .env.example to .env and fill it in.",
    );
  }

  const client = new Anthropic();
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 4096,
    thinking: { type: "adaptive" },
    system: [
      {
        type: "text",
        text: SYSTEM_PROMPT,
        cache_control: { type: "ephemeral" },
      },
    ],
    output_config: { format: { type: "json_schema", schema: DECISION_SCHEMA } },
    messages: [
      {
        role: "user",
        content: USER_PROMPT_TEMPLATE({
          ...ctx,
          now: new Date().toISOString(),
        }),
      },
    ],
  });

  if (response.stop_reason === "refusal") {
    throw new Error(`Claude declined to analyze campaign "${ctx.name}" (stop_reason: refusal).`);
  }

  const textBlock = response.content.find((b) => b.type === "text");
  if (!textBlock) throw new Error("No text content in Claude response.");
  return JSON.parse(textBlock.text);
}

export { MODEL, SYSTEM_PROMPT, DECISION_SCHEMA };
