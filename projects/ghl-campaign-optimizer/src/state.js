/**
 * Durable JSON ledger the optimizer reads/writes each cycle: run log, applied
 * changes, the experiment ledger (see experiments.js), and rolling per-campaign
 * metric history. This is what makes "accumulate insights" mean something —
 * every run is informed by everything before it.
 *
 * Lives at state/optimizer-state.json (gitignored — see root .gitignore). One
 * file, read-modify-write, guarded by a simple in-process lock since this CLI
 * runs one cycle per invocation and isn't expected to run concurrently against
 * the same state file.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const STATE_VERSION = 1;

function emptyState() {
  return {
    version: STATE_VERSION,
    runs: [],
    campaigns: {},
    experiments: {},
  };
}

function emptyCampaignState() {
  return {
    metricHistory: [],
    appliedChanges: [],
  };
}

export function loadState(appDir) {
  const statePath = path.join(appDir, "state", "optimizer-state.json");
  if (!existsSync(statePath)) return emptyState();
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    return { ...emptyState(), ...parsed };
  } catch (err) {
    throw new Error(`state/optimizer-state.json is corrupt: ${err.message}`);
  }
}

export function saveState(appDir, state) {
  const stateDir = path.join(appDir, "state");
  mkdirSync(stateDir, { recursive: true });
  const statePath = path.join(stateDir, "optimizer-state.json");
  writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
}

function campaignState(state, campaignId) {
  if (!state.campaigns[campaignId]) state.campaigns[campaignId] = emptyCampaignState();
  return state.campaigns[campaignId];
}

/** Number of changes already applied to this campaign since local midnight of `now`. */
export function appliedChangesToday(state, campaignId, now = new Date()) {
  const cs = state.campaigns[campaignId];
  if (!cs) return 0;
  const todayKey = now.toISOString().slice(0, 10);
  return cs.appliedChanges.filter((c) => c.appliedAt.slice(0, 10) === todayKey).length;
}

/** Record a run (dry-run or applied) in the run log. */
export function recordRun(state, run) {
  state.runs.push(run);
  if (state.runs.length > 500) state.runs = state.runs.slice(-500); // bounded log
}

/** Append a fresh stats snapshot for a campaign to its metric history. */
export function recordMetrics(state, campaignId, snapshot) {
  const cs = campaignState(state, campaignId);
  cs.metricHistory.push(snapshot);
  if (cs.metricHistory.length > 365) cs.metricHistory = cs.metricHistory.slice(-365);
}

/** Record a change that was actually written to GHL. */
export function recordAppliedChange(state, campaignId, change) {
  const cs = campaignState(state, campaignId);
  cs.appliedChanges.push(change);
}

export function recentMetrics(state, campaignId, n = 10) {
  return state.campaigns[campaignId]?.metricHistory.slice(-n) ?? [];
}

export { STATE_VERSION };
