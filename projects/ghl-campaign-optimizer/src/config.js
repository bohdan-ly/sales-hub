/**
 * Load and validate config.json: which campaigns to optimize, their goals, and
 * the guardrails bounding what the AI decision engine is allowed to do.
 *
 * config.json is per-deployment and gitignored — see config.example.json for
 * the shape and defaults.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const GOALS = new Set(["opens", "clicks", "replies", "conversions", "revenue"]);
const CHANGE_TYPES = new Set(["subject", "preheader", "send_time", "segment", "content_block"]);

export function loadConfig(appDir) {
  const configPath = path.join(appDir, "config.json");
  if (!existsSync(configPath)) {
    throw new ConfigError(
      `config.json not found at ${configPath}\n` +
        `Copy config.example.json to config.json and fill in your campaign IDs.`,
    );
  }

  let raw;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (err) {
    throw new ConfigError(`config.json is not valid JSON: ${err.message}`);
  }

  const defaultGuardrails = normalizeGuardrails(raw.defaults?.guardrails ?? {}, "defaults.guardrails");

  if (!Array.isArray(raw.campaigns) || raw.campaigns.length === 0) {
    throw new ConfigError(`config.json must define a non-empty "campaigns" array`);
  }

  const campaigns = raw.campaigns.map((c, i) => normalizeCampaign(c, i, defaultGuardrails));

  const seen = new Set();
  for (const c of campaigns) {
    if (seen.has(c.campaignId)) throw new ConfigError(`config.json: duplicate campaignId "${c.campaignId}"`);
    seen.add(c.campaignId);
  }

  return { defaultGuardrails, campaigns };
}

function normalizeCampaign(c, index, defaultGuardrails) {
  const label = `config.json campaigns[${index}]`;
  if (!c.campaignId || typeof c.campaignId !== "string") {
    throw new ConfigError(`${label}: missing/invalid "campaignId"`);
  }
  if (c.campaignId === "REPLACE_ME") {
    throw new ConfigError(`${label}: campaignId is still the placeholder "REPLACE_ME" — set a real GHL campaign id`);
  }
  if (!c.goal || !GOALS.has(c.goal)) {
    throw new ConfigError(`${label}: "goal" must be one of ${[...GOALS].join(", ")}, got ${JSON.stringify(c.goal)}`);
  }
  return {
    campaignId: c.campaignId,
    name: c.name ?? c.campaignId,
    goal: c.goal,
    guardrails: { ...defaultGuardrails, ...normalizeGuardrails(c.guardrails ?? {}, `${label}.guardrails`, true) },
  };
}

function normalizeGuardrails(g, label, partial = false) {
  const out = {};

  if (g.maxChangesPerCampaignPerDay !== undefined) {
    if (!Number.isInteger(g.maxChangesPerCampaignPerDay) || g.maxChangesPerCampaignPerDay < 0) {
      throw new ConfigError(`${label}.maxChangesPerCampaignPerDay must be a non-negative integer`);
    }
    out.maxChangesPerCampaignPerDay = g.maxChangesPerCampaignPerDay;
  } else if (!partial) {
    out.maxChangesPerCampaignPerDay = 2;
  }

  if (g.allowedChangeTypes !== undefined) {
    if (!Array.isArray(g.allowedChangeTypes) || g.allowedChangeTypes.some((t) => !CHANGE_TYPES.has(t))) {
      throw new ConfigError(
        `${label}.allowedChangeTypes must be a subset of ${[...CHANGE_TYPES].join(", ")}`,
      );
    }
    out.allowedChangeTypes = g.allowedChangeTypes;
  } else if (!partial) {
    out.allowedChangeTypes = [...CHANGE_TYPES];
  }

  if (g.quietHours !== undefined) {
    const { tz, start, end } = g.quietHours;
    if (!tz || !/^\d{2}:\d{2}$/.test(start ?? "") || !/^\d{2}:\d{2}$/.test(end ?? "")) {
      throw new ConfigError(`${label}.quietHours must be { tz, start: "HH:MM", end: "HH:MM" }`);
    }
    out.quietHours = { tz, start, end };
  } else if (!partial) {
    out.quietHours = { tz: "UTC", start: "21:00", end: "08:00" };
  }

  if (g.minSampleSize !== undefined) {
    if (!Number.isInteger(g.minSampleSize) || g.minSampleSize < 0) {
      throw new ConfigError(`${label}.minSampleSize must be a non-negative integer`);
    }
    out.minSampleSize = g.minSampleSize;
  } else if (!partial) {
    out.minSampleSize = 500;
  }

  if (g.holdoutPercent !== undefined) {
    if (typeof g.holdoutPercent !== "number" || g.holdoutPercent < 0 || g.holdoutPercent > 100) {
      throw new ConfigError(`${label}.holdoutPercent must be a number between 0 and 100`);
    }
    out.holdoutPercent = g.holdoutPercent;
  } else if (!partial) {
    out.holdoutPercent = 10;
  }

  return out;
}

export class ConfigError extends Error {}

export const KNOWN_GOALS = GOALS;
export const KNOWN_CHANGE_TYPES = CHANGE_TYPES;
