#!/usr/bin/env node
/**
 * GHL Campaign Optimizer — CLI entry / daily-cycle orchestrator.
 *
 * One invocation = one optimization cycle over the campaigns in config.json:
 *   fetch stats -> load history/experiments -> AI decides changes ->
 *   guardrails filter -> (dry-run report | --apply mutate GHL) -> persist
 *   state -> write report.
 *
 * Usage:
 *   node scripts/hub.mjs run ghl-campaign-optimizer -- [flags]
 *     --check              Verify token + list campaigns + fetch stats. No AI, no writes.
 *     --campaign <id>      Target one campaign (default: all in config.json).
 *     --goal <metric>      Override the configured goal for this run.
 *     --apply              Actually write approved changes to GHL (default: dry-run).
 *     --date <YYYY-MM-DD>  Override run date (stats window / output folder).
 *     --out <dir>          Override output dir.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, ConfigError } from "./config.js";
import { GhlClient, GhlApiError } from "./ghl.js";
import { applyGuardrails } from "./guardrails.js";
import { loadState, saveState, appliedChangesToday, recordRun, recordMetrics, recordAppliedChange } from "./state.js";
import { filterOverlappingExperiments, startExperiments, evaluateExperiments, activeExperiments } from "./experiments.js";
import { decide } from "./optimizer.js";
import { renderReportMd } from "./report.js";

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Load app-local .env if present (native Node >= 20.12, no dependency needed)
const envFile = path.join(APP_DIR, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

function parseArgs(argv) {
  const flags = { check: false, campaign: null, goal: null, apply: false, date: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") flags.check = true;
    else if (a === "--apply") flags.apply = true;
    else if (a === "--campaign") flags.campaign = argv[++i];
    else if (a === "--goal") flags.goal = argv[++i];
    else if (a === "--date") flags.date = argv[++i];
    else if (a === "--out") flags.out = argv[++i];
  }
  return flags;
}

/**
 * Map raw GHL stats to the normalized snapshot shape used by experiments.js
 * and knowledge distillation. GHL's exact response field names could not be
 * confirmed from docs at scaffold time (see README "Open item"); this reads
 * defensively across likely field-name variants and keeps `.raw` for
 * inspection via --check.
 */
function normalizeStats(rawStatsResponse) {
  const s = rawStatsResponse.stats ?? rawStatsResponse.raw ?? {};
  const pick = (...keys) => {
    for (const k of keys) {
      if (typeof s[k] === "number") return s[k];
    }
    return 0;
  };
  return {
    capturedAt: new Date().toISOString(),
    sent: pick("sent", "totalSent", "delivered_attempts"),
    delivered: pick("delivered", "totalDelivered"),
    opens: pick("opens", "opened", "totalOpens", "uniqueOpens"),
    clicks: pick("clicks", "clicked", "totalClicks", "uniqueClicks"),
    replies: pick("replies", "replied"),
    conversions: pick("conversions", "converted"),
    revenue: pick("revenue", "totalRevenue"),
    bounces: pick("bounces", "bounced"),
    unsubscribes: pick("unsubscribes", "unsubscribed"),
    raw: s,
  };
}

/** Route an approved change to the right GHL client call. */
async function applyChangeToGhl(ghl, campaignId, change) {
  switch (change.change_type) {
    case "subject":
      return ghl.updateCampaign(campaignId, { subject: change.payload.subject });
    case "preheader":
      return ghl.updateCampaign(campaignId, { preheader: change.payload.preheader });
    case "content_block":
      return ghl.updateCampaign(campaignId, { contentBlocks: [change.payload] });
    case "segment":
      return ghl.updateCampaign(campaignId, change.payload);
    case "send_time":
      return ghl.scheduleCampaign(campaignId, { sendAt: change.payload.sendAt });
    default:
      throw new Error(`unknown change_type "${change.change_type}"`);
  }
}

async function runCheck(ghl) {
  console.log("[ghl-campaign-optimizer] --check: verifying GHL connectivity (no AI, no writes)");
  const { items } = await ghl.listCampaigns({ limit: 5 });
  console.log(`[ghl-campaign-optimizer] listCampaigns OK — ${items.length} campaign(s) in first page`);
  if (items[0]?.id) {
    const stats = await ghl.getCampaignStats(items[0].id);
    console.log("[ghl-campaign-optimizer] sample stats response:");
    console.log(JSON.stringify(stats.raw, null, 2));
  }
  console.log("[ghl-campaign-optimizer] --check passed.");
  return 0;
}

async function runCycle({ ghl, config, state, flags, runDate, outDir }) {
  const targets = flags.campaign
    ? config.campaigns.filter((c) => c.campaignId === flags.campaign)
    : config.campaigns;

  if (targets.length === 0) {
    console.error(`[ghl-campaign-optimizer] no matching campaign in config.json for --campaign ${flags.campaign}`);
    return 1;
  }

  const results = [];

  for (const target of targets) {
    const goal = flags.goal ?? target.goal;
    console.log(`[ghl-campaign-optimizer] === ${target.name} (${target.campaignId}) — goal: ${goal} ===`);

    try {
      const campaignResp = await ghl.getCampaign(target.campaignId);
      const campaignStatus = campaignResp.campaign?.status ?? "unknown";
      const statsResp = await ghl.getCampaignStats(target.campaignId);
      const snapshot = normalizeStats(statsResp);

      // Conclude any experiments old enough to evaluate against this fresh snapshot.
      const concludedExperiments = evaluateExperiments(state, target.campaignId, { currentMetrics: snapshot });

      const experimentOutcomes = activeExperiments(state, target.campaignId)
        .filter((e) => e.status === "concluded")
        .slice(-5)
        .map((e) => e.outcome);

      recordMetrics(state, target.campaignId, snapshot);

      const decision = await decide({
        campaignId: target.campaignId,
        name: target.name,
        goal,
        allowedChangeTypes: target.guardrails.allowedChangeTypes,
        stats: snapshot,
        metricHistory: state.campaigns[target.campaignId]?.metricHistory.slice(-10) ?? [],
        experimentOutcomes,
      });

      const appliedTodayCount = appliedChangesToday(state, target.campaignId, new Date(runDate));
      const guardrailResult = applyGuardrails(decision.changes, {
        campaignStatus,
        appliedTodayCount,
        sampleSize: snapshot.sent,
        guardrails: target.guardrails,
      });

      const { eligible, blocked } = filterOverlappingExperiments(
        guardrailResult.approved,
        activeExperiments(state, target.campaignId),
      );
      guardrailResult.rejected.push(...blocked);

      const { toApply, experiments } = startExperiments(state, target.campaignId, eligible, {
        goal,
        metricsBefore: snapshot,
        holdoutPercent: target.guardrails.holdoutPercent,
      });
      void experiments; // recorded into state.experiments as a side effect of startExperiments

      const applied = [];
      if (flags.apply) {
        for (const change of toApply) {
          try {
            await applyChangeToGhl(ghl, target.campaignId, change);
            const record = { change_type: change.change_type, payload: change.payload, appliedAt: new Date().toISOString() };
            recordAppliedChange(state, target.campaignId, record);
            applied.push(record);
            console.log(`[ghl-campaign-optimizer] applied ${change.change_type} to ${target.campaignId}`);
          } catch (err) {
            console.error(`[ghl-campaign-optimizer] FAILED to apply ${change.change_type}: ${err.message}`);
            guardrailResult.rejected.push({ change, reason: `GHL write failed: ${err.message}` });
          }
        }
      } else if (toApply.length > 0) {
        console.log(`[ghl-campaign-optimizer] dry-run — ${toApply.length} change(s) would be applied with --apply`);
      }

      results.push({
        campaignId: target.campaignId,
        name: target.name,
        goal,
        decision,
        guardrails: guardrailResult,
        applied,
        concludedExperiments,
      });
    } catch (err) {
      const message = err instanceof GhlApiError ? err.message : (err.stack ?? err.message);
      console.error(`[ghl-campaign-optimizer] error on ${target.name}: ${err.message}`);
      results.push({ campaignId: target.campaignId, name: target.name, goal, error: message });
    }
  }

  recordRun(state, {
    runDate,
    applyMode: flags.apply,
    campaignIds: targets.map((t) => t.campaignId),
    at: new Date().toISOString(),
  });
  saveState(APP_DIR, state);

  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, "decision.json"), JSON.stringify(results, null, 2) + "\n");
  writeFileSync(path.join(outDir, "report.md"), renderReportMd({ runDate, applyMode: flags.apply, results }));

  console.log(`[ghl-campaign-optimizer] done. Report: ${path.join(outDir, "report.md")}`);
  if (!flags.apply) {
    console.log("[ghl-campaign-optimizer] dry run — nothing was written to GHL. Pass --apply to apply guardrail-approved changes.");
  }
  console.log("[ghl-campaign-optimizer] distill durable wins into knowledge/campaign-insights/ (see knowledge/README.md)");

  return results.some((r) => r.error) ? 1 : 0;
}

async function main(argv) {
  const flags = parseArgs(argv);
  const runDate = flags.date ?? new Date().toISOString().slice(0, 10);
  const outDir = flags.out ?? path.join(APP_DIR, "output", runDate);

  let config;
  try {
    config = loadConfig(APP_DIR);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`[ghl-campaign-optimizer] config error: ${err.message}`);
      return 1;
    }
    throw err;
  }

  if (!process.env.GHL_API_TOKEN || !process.env.GHL_LOCATION_ID) {
    console.error(
      "[ghl-campaign-optimizer] GHL_API_TOKEN and GHL_LOCATION_ID must be set.\n" +
        "Copy .env.example to .env and fill it in.",
    );
    return 1;
  }

  const ghl = new GhlClient({
    apiToken: process.env.GHL_API_TOKEN,
    locationId: process.env.GHL_LOCATION_ID,
    baseUrl: process.env.GHL_BASE_URL,
    apiVersion: process.env.GHL_API_VERSION,
  });

  if (flags.check) {
    try {
      return await runCheck(ghl);
    } catch (err) {
      console.error(`[ghl-campaign-optimizer] --check failed: ${err.message}`);
      return 1;
    }
  }

  const state = loadState(APP_DIR);
  return runCycle({ ghl, config, state, flags, runDate, outDir });
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code ?? 0),
  (err) => {
    console.error(`[ghl-campaign-optimizer] fatal error: ${err?.stack ?? err}`);
    process.exit(1);
  },
);
