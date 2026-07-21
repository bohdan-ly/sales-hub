import { test } from "node:test";
import assert from "node:assert/strict";
import { applyGuardrails, withinQuietHours } from "./guardrails.js";

const BASE_GUARDRAILS = {
  maxChangesPerCampaignPerDay: 2,
  allowedChangeTypes: ["subject", "preheader", "send_time"],
  quietHours: { tz: "UTC", start: "21:00", end: "08:00" },
  minSampleSize: 500,
  holdoutPercent: 10,
};

function subjectChange(overrides = {}) {
  return { change_type: "subject", payload: { subject: "New subject" }, ...overrides };
}

test("rejects all changes when the campaign is already sent", () => {
  const { approved, rejected } = applyGuardrails([subjectChange()], {
    campaignStatus: "sent",
    appliedTodayCount: 0,
    sampleSize: 1000,
    guardrails: BASE_GUARDRAILS,
  });
  assert.equal(approved.length, 0);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason, /already sent/);
});

test("rejects all changes when sample size is below minSampleSize", () => {
  const { approved, rejected } = applyGuardrails([subjectChange()], {
    campaignStatus: "draft",
    appliedTodayCount: 0,
    sampleSize: 10,
    guardrails: BASE_GUARDRAILS,
  });
  assert.equal(approved.length, 0);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason, /minSampleSize/);
});

test("rejects a change_type not in the allowlist", () => {
  const { approved, rejected } = applyGuardrails(
    [{ change_type: "content_block", payload: {} }],
    {
      campaignStatus: "draft",
      appliedTodayCount: 0,
      sampleSize: 1000,
      guardrails: BASE_GUARDRAILS,
    },
  );
  assert.equal(approved.length, 0);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason, /allowedChangeTypes/);
});

test("enforces the daily cap across already-applied + this run's approvals", () => {
  const changes = [subjectChange(), subjectChange(), subjectChange()];
  const { approved, rejected } = applyGuardrails(changes, {
    campaignStatus: "draft",
    appliedTodayCount: 1, // 1 already applied today, cap is 2 -> only 1 more allowed
    sampleSize: 1000,
    guardrails: BASE_GUARDRAILS,
  });
  assert.equal(approved.length, 1);
  assert.equal(rejected.length, 2);
  for (const r of rejected) assert.match(r.reason, /maxChangesPerCampaignPerDay/);
});

test("approves changes within all limits", () => {
  const { approved, rejected } = applyGuardrails([subjectChange()], {
    campaignStatus: "draft",
    appliedTodayCount: 0,
    sampleSize: 1000,
    guardrails: BASE_GUARDRAILS,
  });
  assert.equal(approved.length, 1);
  assert.equal(rejected.length, 0);
});

test("withinQuietHours rejects a send_time inside the window (wraps midnight)", () => {
  const now = new Date("2026-07-21T12:00:00Z");
  // 23:00 UTC falls within a 21:00-08:00 UTC quiet window
  const sendAt = "2026-07-21T23:00:00Z";
  const reason = withinQuietHours(sendAt, { tz: "UTC", start: "21:00", end: "08:00" }, now);
  assert.match(reason, /quiet hours/);
});

test("withinQuietHours allows a send_time outside the window", () => {
  const now = new Date("2026-07-21T12:00:00Z");
  const sendAt = "2026-07-22T14:00:00Z"; // 14:00 UTC is outside 21:00-08:00
  const reason = withinQuietHours(sendAt, { tz: "UTC", start: "21:00", end: "08:00" }, now);
  assert.equal(reason, null);
});

test("withinQuietHours rejects a send_time that is not in the future", () => {
  const now = new Date("2026-07-21T12:00:00Z");
  const sendAt = "2026-07-21T10:00:00Z"; // in the past relative to `now`
  const reason = withinQuietHours(sendAt, { tz: "UTC", start: "21:00", end: "08:00" }, now);
  assert.match(reason, /not in the future/);
});

test("send_time change respects quiet hours end-to-end via applyGuardrails", () => {
  const now = new Date("2026-07-21T12:00:00Z");
  const change = {
    change_type: "send_time",
    payload: { sendAt: "2026-07-21T23:00:00Z" }, // inside quiet hours
  };
  const { approved, rejected } = applyGuardrails([change], {
    campaignStatus: "draft",
    appliedTodayCount: 0,
    sampleSize: 1000,
    guardrails: BASE_GUARDRAILS,
    now,
  });
  assert.equal(approved.length, 0);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason, /quiet hours/);
});
