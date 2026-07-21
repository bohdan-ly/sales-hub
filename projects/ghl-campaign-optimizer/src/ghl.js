/**
 * GoHighLevel REST client (native fetch, zero dependencies).
 *
 * Auth: Private Integration Token (single location) — Authorization: Bearer + Version header.
 * Docs: https://marketplace.gohighlevel.com/docs/ghl/emails/update-email-campaign/
 *
 * NOTE: GHL's emails-campaign docs render as a client-side app that did not yield full
 * request/response field schemas at scaffold time. This client intentionally maps only
 * the fields the optimizer actually uses and keeps the raw response under `.raw` on every
 * return value, so callers can inspect real payloads (via `--check`) before trusting new
 * fields. Confirm `GHL_API_VERSION` and body shapes against the live docs before --apply.
 */

export class GhlApiError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = "GhlApiError";
    this.status = status;
    this.body = body;
  }
}

export class GhlClient {
  constructor({ apiToken, locationId, baseUrl, apiVersion, fetchImpl = fetch } = {}) {
    if (!apiToken) throw new Error("GhlClient: apiToken is required (GHL_API_TOKEN)");
    if (!locationId) throw new Error("GhlClient: locationId is required (GHL_LOCATION_ID)");
    this.apiToken = apiToken;
    this.locationId = locationId;
    this.baseUrl = (baseUrl || "https://services.leadconnectorhq.com").replace(/\/$/, "");
    this.apiVersion = apiVersion || "2021-07-28";
    this.fetchImpl = fetchImpl;
  }

  async #request(method, urlPath, { query, body, retries = 2 } = {}) {
    const url = new URL(this.baseUrl + urlPath);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }

    const headers = {
      Authorization: `Bearer ${this.apiToken}`,
      Version: this.apiVersion,
      Accept: "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      let res;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      } catch (err) {
        lastErr = err;
        if (attempt < retries) {
          await sleep(backoffMs(attempt));
          continue;
        }
        throw new GhlApiError(`GHL request failed (network): ${err.message}`, {});
      }

      if (res.status === 429 || res.status >= 500) {
        if (attempt < retries) {
          await sleep(backoffMs(attempt));
          continue;
        }
      }

      const text = await res.text();
      const json = text ? safeJson(text) : null;

      if (!res.ok) {
        throw new GhlApiError(describeError(res.status, json, method, urlPath), {
          status: res.status,
          body: json ?? text,
        });
      }
      return json ?? {};
    }
    throw lastErr;
  }

  /** List email campaigns for the configured location. */
  async listCampaigns({ limit, offset } = {}) {
    const json = await this.#request("GET", `/emails/schedule`, {
      query: { locationId: this.locationId, limit, offset },
    });
    console.log("test", json.schedules);
    const items = json.schedules ?? json.campaigns ?? json.data ?? [];
    return { items, raw: json };
  }

  /** Get a single campaign's current definition (subject, status, schedule, etc.). */
  async getCampaign(campaignId) {
    const json = await this.#request(
      "GET",
      `/emails/locations/${this.locationId}/campaigns/emails/${campaignId}`,
    );
    return { campaign: json.campaign ?? json, raw: json };
  }

  /** Get performance stats (opens/clicks/bounces/...) for a campaign. */
  async getCampaignStats(campaignId, { startDate, endDate } = {}) {
    
    const json = await this.#request(
      "GET",
      `/emails/locations/${this.locationId}/campaigns/emails/${campaignId}`,
      // { query: { startDate, endDate } },
    );
    
    return { stats: json.campaign ?? json, raw: json };
  }

  /**
   * Update a draft campaign. GHL only allows editing campaigns that have not
   * already been sent — the caller (guardrails.js) must confirm campaign
   * status before calling this.
   */
  async updateCampaign(campaignId, patch) {
    const json = await this.#request(
      "PATCH",
      `/emails/locations/${this.locationId}/campaigns/emails/${campaignId}`,
      { body: patch },
    );
    return { campaign: json.campaign ?? json, raw: json };
  }

  /** Schedule (or reschedule) a campaign's send time. */
  async scheduleCampaign(campaignId, schedule) {
    const json = await this.#request(
      "POST",
      `/emails/locations/${this.locationId}/campaigns/emails/${campaignId}/schedule`,
      { body: schedule },
    );
    return { campaign: json.campaign ?? json, raw: json };
  }
}

function describeError(status, json, method, urlPath) {
  const detail = json?.message || json?.error || "";
  const base = `GHL ${method} ${urlPath} -> ${status}`;
  switch (status) {
    case 401:
      return `${base} Unauthorized — check GHL_API_TOKEN. ${detail}`;
    case 403:
      return `${base} Forbidden — token lacks access to this location/scope. ${detail}`;
    case 404:
      return `${base} Not Found — check the campaign/location id. ${detail}`;
    case 422:
      return `${base} Unprocessable Entity — request body rejected. ${detail}`;
    default:
      return `${base} ${detail}`;
  }
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function backoffMs(attempt) {
  return 300 * 2 ** attempt;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
