/**
 * Concurrent experiment ledger.
 *
 * "Concurrently apply different changes and strategies" is implemented as:
 *  - Per campaign, only one *running* experiment per change_type at a time —
 *    changing subject line AND send time in the same overlapping window would
 *    confound which one moved the metric, so a second proposal of a type
 *    already under test is blocked until the first concludes.
 *  - Different change_types CAN run concurrently on the same campaign, and
 *    every campaign in config.json runs its own experiments independently —
 *    that's where the real concurrency lives.
 *  - A holdout slice (guardrails.holdoutPercent) is drawn per experiment: that
 *    fraction of experiments get created but the change is withheld, so their
 *    "before vs after" delta is a control baseline (isolates seasonal / list
 *    drift from the actual effect of the change) instead of being applied.
 *
 * Experiments are stored in state.experiments (see state.js) and evaluated on
 * later runs once enough time has passed (minRunDays).
 */

import { randomUUID } from "node:crypto";

const DEFAULT_MIN_RUN_DAYS = 3;
const DEFAULT_IMPROVEMENT_THRESHOLD = 0.05; // 5% relative lift to call a winner

/** True if `change`'s type already has a running experiment for this campaign. */
export function filterOverlappingExperiments(changes, activeExperiments) {
  const runningTypes = new Set(
    activeExperiments.filter((e) => e.status === "running").map((e) => e.changeType),
  );
  const eligible = [];
  const blocked = [];
  for (const change of changes) {
    if (runningTypes.has(change.change_type)) {
      blocked.push({ change, reason: `an experiment for change_type "${change.change_type}" is already running on this campaign` });
    } else {
      eligible.push(change);
      runningTypes.add(change.change_type); // don't start two of the same type in one run either
    }
  }
  return { eligible, blocked };
}

/** Deterministic-shape holdout draw; injectable randomFn for tests. */
export function isHoldoutDraw(holdoutPercent, randomFn = Math.random) {
  return randomFn() * 100 < holdoutPercent;
}

/**
 * Start one experiment per approved change. Returns which changes should
 * actually be sent to GHL (`toApply`) vs withheld as holdout controls
 * (`toWithhold`), plus the experiment records created (already pushed into
 * `state.experiments`).
 */
export function startExperiments(state, campaignId, approvedChanges, opts) {
  const { goal, metricsBefore, now = new Date(), holdoutPercent = 0, randomFn = Math.random } = opts;

  const toApply = [];
  const toWithhold = [];
  const created = [];

  for (const change of approvedChanges) {
    const isHoldout = isHoldoutDraw(holdoutPercent, randomFn);
    const experiment = {
      id: randomUUID(),
      campaignId,
      changeType: change.change_type,
      goal,
      hypothesis: change.rationale ?? null,
      expectedEffect: change.expected_effect ?? null,
      confidence: change.confidence ?? null,
      payload: change.payload ?? null,
      isHoldout,
      status: "running",
      startedAt: now.toISOString(),
      metricsBefore,
      concludedAt: null,
      metricsAfter: null,
      winner: null,
      outcome: null,
    };
    state.experiments[experiment.id] = experiment;
    created.push(experiment);
    (isHoldout ? toWithhold : toApply).push({ ...change, experiment_id: experiment.id });
  }

  return { toApply, toWithhold, experiments: created };
}

/**
 * Evaluate running experiments for `campaignId` that are old enough, comparing
 * `currentMetrics` (the fresh stats snapshot for this run) against each
 * experiment's `metricsBefore` on its goal metric. Concludes and mutates
 * matching entries in state.experiments; returns the list just concluded.
 */
export function evaluateExperiments(state, campaignId, opts) {
  const {
    currentMetrics,
    now = new Date(),
    minRunDays = DEFAULT_MIN_RUN_DAYS,
    improvementThreshold = DEFAULT_IMPROVEMENT_THRESHOLD,
  } = opts;

  const concluded = [];

  for (const experiment of Object.values(state.experiments)) {
    if (experiment.campaignId !== campaignId || experiment.status !== "running") continue;

    const ageDays = (now.getTime() - new Date(experiment.startedAt).getTime()) / 86_400_000;
    if (ageDays < minRunDays) continue;

    const before = goalValue(experiment.metricsBefore, experiment.goal);
    const after = goalValue(currentMetrics, experiment.goal);
    const relativeLift = before > 0 ? (after - before) / before : after > 0 ? 1 : 0;

    let winner;
    if (relativeLift >= improvementThreshold) winner = experiment.isHoldout ? "holdout" : "variant";
    else if (relativeLift <= -improvementThreshold) winner = experiment.isHoldout ? "variant" : "holdout";
    else winner = "inconclusive";

    experiment.status = "concluded";
    experiment.concludedAt = now.toISOString();
    experiment.metricsAfter = currentMetrics;
    experiment.winner = winner;
    experiment.outcome = describeOutcome(experiment, before, after, relativeLift, winner);

    concluded.push(experiment);
  }

  return concluded;
}

function describeOutcome(experiment, before, after, relativeLift, winner) {
  const pct = (relativeLift * 100).toFixed(1);
  const role = experiment.isHoldout ? "holdout (change withheld)" : "variant (change applied)";
  return (
    `[${experiment.changeType}] ${role} — goal "${experiment.goal}" moved ${before.toFixed(4)} -> ` +
    `${after.toFixed(4)} (${pct}% relative). Winner: ${winner}.`
  );
}

/** Extract the goal-relevant number from a metrics snapshot, as a rate where sensible. */
export function goalValue(metrics, goal) {
  if (!metrics) return 0;
  if (goal === "revenue") return metrics.revenue ?? 0;
  const denominator = metrics.delivered ?? metrics.sent ?? 0;
  const numerator = metrics[goal] ?? 0;
  return denominator > 0 ? numerator / denominator : 0;
}

export function activeExperiments(state, campaignId) {
  return Object.values(state.experiments).filter((e) => e.campaignId === campaignId);
}

export const DEFAULTS = { minRunDays: DEFAULT_MIN_RUN_DAYS, improvementThreshold: DEFAULT_IMPROVEMENT_THRESHOLD };
