import { test } from "node:test";
import assert from "node:assert/strict";
import {
  filterOverlappingExperiments,
  isHoldoutDraw,
  startExperiments,
  evaluateExperiments,
  activeExperiments,
  goalValue,
} from "./experiments.js";

function freshState() {
  return { version: 1, runs: [], campaigns: {}, experiments: {} };
}

test("goalValue computes a rate for non-revenue goals and a raw number for revenue", () => {
  const metrics = { sent: 1000, delivered: 900, opens: 180, clicks: 45, revenue: 500 };
  assert.equal(goalValue(metrics, "opens"), 180 / 900);
  assert.equal(goalValue(metrics, "clicks"), 45 / 900);
  assert.equal(goalValue(metrics, "revenue"), 500);
});

test("goalValue returns 0 for null/undefined metrics", () => {
  assert.equal(goalValue(null, "opens"), 0);
  assert.equal(goalValue(undefined, "revenue"), 0);
});

test("filterOverlappingExperiments blocks a change whose type already has a running experiment", () => {
  const state = freshState();
  const active = [
    { id: "e1", campaignId: "camp1", changeType: "subject", status: "running" },
  ];
  const proposed = [
    { change_type: "subject", payload: {} },
    { change_type: "send_time", payload: {} },
  ];
  const { eligible, blocked } = filterOverlappingExperiments(proposed, active);
  assert.equal(eligible.length, 1);
  assert.equal(eligible[0].change_type, "send_time");
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].change.change_type, "subject");
  void state;
});

test("filterOverlappingExperiments blocks two proposals of the same type within one run", () => {
  const proposed = [
    { change_type: "subject", payload: { subject: "A" } },
    { change_type: "subject", payload: { subject: "B" } },
  ];
  const { eligible, blocked } = filterOverlappingExperiments(proposed, []);
  assert.equal(eligible.length, 1);
  assert.equal(blocked.length, 1);
});

test("isHoldoutDraw respects the injected random function", () => {
  assert.equal(isHoldoutDraw(10, () => 0.05), true); // 5 < 10
  assert.equal(isHoldoutDraw(10, () => 0.5), false); // 50 >= 10
});

test("startExperiments splits changes into apply vs withhold based on holdout draws", () => {
  const state = freshState();
  const changes = [
    { change_type: "subject", payload: { subject: "A" }, rationale: "r1" },
    { change_type: "send_time", payload: { sendAt: "2026-08-01T10:00:00Z" }, rationale: "r2" },
  ];
  // Alternate draws: first is holdout, second is not.
  let call = 0;
  const randomFn = () => (call++ === 0 ? 0.01 : 0.99);

  const { toApply, toWithhold, experiments } = startExperiments(state, "camp1", changes, {
    goal: "opens",
    metricsBefore: { sent: 1000, delivered: 900, opens: 100 },
    holdoutPercent: 10,
    randomFn,
  });

  assert.equal(experiments.length, 2);
  assert.equal(toWithhold.length, 1);
  assert.equal(toApply.length, 1);
  assert.equal(toWithhold[0].change_type, "subject");
  assert.equal(toApply[0].change_type, "send_time");
  assert.equal(Object.keys(state.experiments).length, 2);
  assert.equal(activeExperiments(state, "camp1").length, 2);
});

test("evaluateExperiments leaves young experiments running", () => {
  const state = freshState();
  const now = new Date("2026-08-01T00:00:00Z");
  startExperiments(state, "camp1", [{ change_type: "subject", payload: {}, rationale: "r" }], {
    goal: "opens",
    metricsBefore: { sent: 1000, delivered: 900, opens: 90 },
    holdoutPercent: 0,
    randomFn: () => 0.99, // never holdout
    now,
  });

  const oneDayLater = new Date("2026-08-02T00:00:00Z");
  const concluded = evaluateExperiments(state, "camp1", {
    currentMetrics: { sent: 1000, delivered: 900, opens: 150 },
    now: oneDayLater,
    minRunDays: 3,
  });
  assert.equal(concluded.length, 0);
  assert.equal(activeExperiments(state, "camp1")[0].status, "running");
});

test("evaluateExperiments concludes a variant as winner when the goal metric improved", () => {
  const state = freshState();
  const start = new Date("2026-08-01T00:00:00Z");
  startExperiments(state, "camp1", [{ change_type: "subject", payload: {}, rationale: "r" }], {
    goal: "opens",
    metricsBefore: { sent: 1000, delivered: 900, opens: 90 }, // rate ~0.1
    holdoutPercent: 0,
    randomFn: () => 0.99, // variant, not holdout
    now: start,
  });

  const later = new Date("2026-08-05T00:00:00Z"); // 4 days later, past minRunDays default
  const concluded = evaluateExperiments(state, "camp1", {
    currentMetrics: { sent: 1000, delivered: 900, opens: 200 }, // rate ~0.222, well above +5%
    now: later,
  });

  assert.equal(concluded.length, 1);
  assert.equal(concluded[0].winner, "variant");
  assert.equal(concluded[0].status, "concluded");
});

test("evaluateExperiments concludes inconclusive when the metric barely moves", () => {
  const state = freshState();
  const start = new Date("2026-08-01T00:00:00Z");
  startExperiments(state, "camp1", [{ change_type: "subject", payload: {}, rationale: "r" }], {
    goal: "opens",
    metricsBefore: { sent: 1000, delivered: 1000, opens: 100 }, // rate 0.1
    holdoutPercent: 0,
    randomFn: () => 0.99,
    now: start,
  });

  const later = new Date("2026-08-05T00:00:00Z");
  const concluded = evaluateExperiments(state, "camp1", {
    currentMetrics: { sent: 1000, delivered: 1000, opens: 101 }, // rate 0.101, ~1% relative lift
    now: later,
  });

  assert.equal(concluded.length, 1);
  assert.equal(concluded[0].winner, "inconclusive");
});
