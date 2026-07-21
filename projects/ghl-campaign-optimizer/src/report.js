/**
 * Render a per-run report: what was proposed, what was approved/rejected by
 * guardrails, what was actually applied (or would be, in dry-run), and any
 * experiments concluded this cycle. One report per run, written to
 * output/<date>/report.md alongside a raw decision.json.
 */

export function renderReportMd({ runDate, applyMode, results }) {
  const sections = results.map((r) => renderCampaignSection(r));
  return `# GHL Campaign Optimizer — Run Report

Generated: ${runDate}
Mode: ${applyMode ? "**APPLY** (changes written to GHL)" : "DRY RUN (no changes written)"}

${sections.join("\n\n")}
`;
}

function renderCampaignSection(r) {
  const { campaignId, name, goal, decision, guardrails, applied, concludedExperiments, error } = r;

  if (error) {
    return `## ${name} (${campaignId})\n\n**Skipped — error:** ${error}`;
  }

  const proposedRows =
    decision.changes.length === 0
      ? "- None proposed this cycle."
      : decision.changes
          .map(
            (c) =>
              `- **${c.change_type}** (confidence: ${c.confidence}) — ${c.rationale}\n  Expected: ${c.expected_effect}\n  Payload: \`${JSON.stringify(c.payload)}\``,
          )
          .join("\n");

  const approvedRows =
    guardrails.approved.length === 0
      ? "- None."
      : guardrails.approved.map((c) => `- **${c.change_type}** — \`${JSON.stringify(c.payload)}\``).join("\n");

  const rejectedRows =
    guardrails.rejected.length === 0
      ? "- None."
      : guardrails.rejected.map((r) => `- **${r.change.change_type}** — ${r.reason}`).join("\n");

  const appliedRows =
    !applied || applied.length === 0
      ? "- None (dry run, or nothing approved)."
      : applied.map((a) => `- **${a.change_type}** applied at ${a.appliedAt}`).join("\n");

  const experimentRows =
    concludedExperiments.length === 0
      ? "- None concluded this cycle."
      : concludedExperiments.map((e) => `- ${e.outcome}`).join("\n");

  return `## ${name} (${campaignId})

Goal: **${goal}**

### Proposed by AI
${proposedRows}

### Guardrail-approved
${approvedRows}

### Guardrail-rejected
${rejectedRows}

### Applied to GHL
${appliedRows}

### Experiments concluded this cycle
${experimentRows}

**Summary:** ${decision.summary}`;
}
