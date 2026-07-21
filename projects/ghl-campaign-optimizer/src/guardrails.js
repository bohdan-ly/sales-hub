/**
 * Pure guardrail filters. Nothing here talks to the network or the filesystem —
 * every function takes plain data in and returns plain data out, so it's cheap
 * to unit test (see guardrails.test.js) and cheap to reason about before wiring
 * it in front of anything that can mutate a live GHL campaign.
 *
 * applyGuardrails() is the single entry point index.js calls between the AI
 * decision (optimizer.js) and any write (ghl.js / experiments.js).
 */

const SENT_STATUSES = new Set(["sent", "sending", "completed", "published"]);

/**
 * @param {object[]} changes - proposed changes from optimizer.js, each
 *   { change_type, payload, ... }
 * @param {object} context
 * @param {string} context.campaignStatus - current GHL campaign status
 * @param {number} context.appliedTodayCount - changes already applied to this
 *   campaign so far today (from state.js)
 * @param {number} context.sampleSize - recipients/opens the stats are based on
 * @param {object} context.guardrails - resolved guardrails for this campaign
 *   (see config.js normalizeGuardrails)
 * @param {Date} [context.now] - injectable for tests; defaults to `new Date()`
 * @returns {{ approved: object[], rejected: { change: object, reason: string }[] }}
 */
export function applyGuardrails(changes, context) {
  const { campaignStatus, appliedTodayCount, sampleSize, guardrails, now = new Date() } = context;

  const approved = [];
  const rejected = [];

  if (SENT_STATUSES.has(String(campaignStatus).toLowerCase())) {
    for (const change of changes) {
      rejected.push({ change, reason: `campaign status is "${campaignStatus}" — already sent, cannot edit` });
    }
    return { approved, rejected };
  }

  if (typeof sampleSize === "number" && sampleSize < guardrails.minSampleSize) {
    for (const change of changes) {
      rejected.push({
        change,
        reason: `sample size ${sampleSize} is below minSampleSize ${guardrails.minSampleSize} — too noisy to act on`,
      });
    }
    return { approved, rejected };
  }

  let remainingToday = guardrails.maxChangesPerCampaignPerDay - appliedTodayCount;

  for (const change of changes) {
    if (!guardrails.allowedChangeTypes.includes(change.change_type)) {
      rejected.push({ change, reason: `change_type "${change.change_type}" is not in allowedChangeTypes` });
      continue;
    }

    if (remainingToday <= 0) {
      rejected.push({
        change,
        reason: `maxChangesPerCampaignPerDay (${guardrails.maxChangesPerCampaignPerDay}) already reached`,
      });
      continue;
    }

    if (change.change_type === "send_time") {
      const sendAt = change.payload?.sendAt;
      const quietReason = sendAt ? withinQuietHours(sendAt, guardrails.quietHours, now) : null;
      if (quietReason) {
        rejected.push({ change, reason: quietReason });
        continue;
      }
    }

    approved.push(change);
    remainingToday -= 1;
  }

  return { approved, rejected };
}

/**
 * Returns a rejection reason string if `isoDate` falls inside the configured
 * quiet-hours window in `quietHours.tz`, or null if it's outside the window
 * (i.e. allowed). Window may wrap past midnight (e.g. 21:00 -> 08:00).
 */
export function withinQuietHours(isoDate, quietHours, now = new Date()) {
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) {
    return `send_time payload.sendAt "${isoDate}" is not a valid date`;
  }
  if (date.getTime() <= now.getTime()) {
    return `send_time payload.sendAt "${isoDate}" is not in the future`;
  }

  const { hour, minute } = getLocalTime(date, quietHours.tz);
  const minutesOfDay = hour * 60 + minute;
  const start = toMinutes(quietHours.start);
  const end = toMinutes(quietHours.end);

  const inWindow = start <= end
    ? minutesOfDay >= start && minutesOfDay < end
    : minutesOfDay >= start || minutesOfDay < end; // wraps midnight

  return inWindow
    ? `send_time ${isoDate} falls within quiet hours ${quietHours.start}-${quietHours.end} (${quietHours.tz})`
    : null;
}

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function getLocalTime(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === "hour").value);
  const minute = Number(parts.find((p) => p.type === "minute").value);
  return { hour, minute };
}

export const SENT_CAMPAIGN_STATUSES = SENT_STATUSES;
