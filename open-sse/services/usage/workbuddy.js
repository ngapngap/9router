/**
 * WorkBuddy / WorkBuddy AI usage handler
 *
 * Both providers ride the same Tencent billing endpoint under their own
 * registry entry (own User-Agent and, for AI, its own domain).
 *
 * Quota lives behind a billing endpoint (POST, payload wrapped twice
 * under data.Response.Data). It mixes two credit types that must NOT be merged:
 *
 *  - Refill / base ("基础体验包"): a recurring allowance whose cycle resets long
 *    before the resource itself expires (CycleEndTime << DeductionEndTime). The
 *    live numbers live in the *Cycle* fields (e.g. CycleCapacityUsed 6.54 / 500)
 *    and resetAt is the next monthly refresh.
 *  - Bonus ("活动赠送包"): one-shot credits that run a single cycle and then
 *    expire for good (CycleEndTime == DeductionEndTime). Numbers live in the
 *    plain Capacity fields.
 *
 * We surface one quota row per package — a cadence label (Monthly/Weekly/Daily)
 * for refill packs, "Bonus Pack N" for bonus packs (soonest-expiring first).
 */

import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { PROVIDERS } from "../../providers/index.js";
import { U, parseResetTime } from "./shared.js";

// Prefer the *Precise string fields (exact), fall back to the numeric ones.
function num(precise, plain) {
  const n = Number(precise ?? plain);
  return Number.isFinite(n) ? n : 0;
}

// Label a refill pack by its cycle length (Monthly is the common WorkBuddy case).
function refillCadence(acc) {
  const start = parseResetTime(acc.CycleStartTime);
  const end = parseResetTime(acc.CycleEndTime);
  if (start && end) {
    const days = (new Date(end).getTime() - new Date(start).getTime()) / 86400000;
    if (days <= 1.5) return "Daily";
    if (days <= 10) return "Weekly";
  }
  return "Monthly";
}

async function fetchWorkBuddyUsage(providerId, accessToken, apiKey, providerSpecificData, proxyOptions = null) {
  const providerName = providerId === "workbuddy-ai" ? "WorkBuddy AI" : "WorkBuddy";
  const token = accessToken || apiKey;
  if (!token) {
    return { message: `${providerName} credential not available.` };
  }
  const usageUrl = U(providerId).url;
  if (!usageUrl) {
    return { message: `${providerName} quota endpoint not configured.` };
  }

  try {
    const response = await proxyAwareFetch(usageUrl, {
      method: "POST",
      headers: {
        ...(PROVIDERS[providerId]?.headers || {}),
        ...(providerSpecificData?.uid ? { "X-User-Id": String(providerSpecificData.uid) } : {}),
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: "{}",
    }, proxyOptions);

    if (response.status === 401 || response.status === 403) {
      return { message: `${providerName} credential invalid or expired.` };
    }
    if (!response.ok) {
      return { message: `${providerName} quota API error (${response.status}).` };
    }

    const json = await response.json();
    if (json?.code !== 0) {
      // Upstream messages may echo a token or authenticated proxy URL.
      return { message: `${providerName} quota request rejected.` };
    }

    const data = json?.data?.Response?.Data || {};
    const accounts = Array.isArray(data.Accounts) ? data.Accounts : [];
    if (accounts.length === 0) {
      return { message: `${providerName} connected. No credit package found.` };
    }

    const cycleEndMs = (acc) => {
      const r = parseResetTime(acc.CycleEndTime);
      return r ? new Date(r).getTime() : Number.POSITIVE_INFINITY;
    };
    // Refill packs roll into a new cycle before the resource expires; bonus packs
    // end exactly at expiry. >2d gap between cycle end and validity end = refill.
    const REFILL_GAP_MS = 2 * 24 * 60 * 60 * 1000;
    const isRefill = (acc) => {
      const ce = cycleEndMs(acc);
      const deductionEnd = parseResetTime(acc.DeductionEndTime);
      const de = deductionEnd ? new Date(deductionEnd).getTime() : NaN;
      return Number.isFinite(ce) && Number.isFinite(de) && de - ce > REFILL_GAP_MS;
    };
    const byExpiry = (a, b) => cycleEndMs(a) - cycleEndMs(b);

    const refills = accounts.filter(isRefill).sort(byExpiry);
    const bonuses = accounts.filter((a) => !isRefill(a)).sort(byExpiry);

    const quotas = {};
    // Refill packs first: cadence-labelled, using the *Cycle* balance and
    // resetting at the next refresh.
    const seenRefill = {};
    refills.forEach((acc) => {
      const base = refillCadence(acc);
      seenRefill[base] = (seenRefill[base] || 0) + 1;
      const name = seenRefill[base] > 1 ? `${base} ${seenRefill[base]}` : base;
      quotas[name] = {
        used: num(acc.CycleCapacityUsedPrecise, acc.CycleCapacityUsed),
        total: num(acc.CycleCapacitySizePrecise, acc.CycleCapacitySize),
        resetAt: parseResetTime(acc.CycleEndTime),
        unlimited: false,
        // Recurring allowance: the CycleEndTime is the next refresh, not the
        // final expiry. The UI must show "Resets in", not "Expires in".
        recurring: true,
      };
    });
    // Bonus packs: use the lifetime Capacity balance; resetAt is the expiry.
    // These are one-shot credits (CycleEndTime == DeductionEndTime), so they
    // never replenish — mark recurring:false so the UI shows "Expires in"
    // instead of implying a monthly refill.
    bonuses.forEach((acc, i) => {
      quotas[`Bonus Pack ${i + 1}`] = {
        used: num(acc.CapacityUsedPrecise, acc.CapacityUsed),
        total: num(acc.CapacitySizePrecise, acc.CapacitySize),
        resetAt: parseResetTime(acc.CycleEndTime),
        unlimited: false,
        recurring: false,
      };
    });

    const basePkg = refills[0] || accounts[0] || {};
    const plan = basePkg.PackageName || basePkg.SubProductName || providerName;

    return { plan, quotas };
  } catch {
    // Do not expose transport/parser errors: they may contain bearer credentials
    // or proxy userinfo. In particular, never replay proxy-policy failures directly.
    return { message: `${providerName} quota request failed.` };
  }
}

export async function getWorkBuddyUsage(accessToken, apiKey, providerSpecificData, proxyOptions = null) {
  return fetchWorkBuddyUsage("workbuddy", accessToken, apiKey, providerSpecificData, proxyOptions);
}

export async function getWorkBuddyAiUsage(accessToken, apiKey, providerSpecificData, proxyOptions = null) {
  return fetchWorkBuddyUsage("workbuddy-ai", accessToken, apiKey, providerSpecificData, proxyOptions);
}
