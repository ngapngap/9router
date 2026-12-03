import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { makeKv } from "../helpers/kvStore.js";

import { PROVIDER_PRICING, getPricingForModel as resolveConst } from "../../../../open-sse/providers/pricing.js";

const pricingKv = makeKv("pricing");
const CACHE_TTL_MS = 5000;

// Next route bundles can have independent copies of this module.
const CACHE_KEY = Symbol.for("9router.pricingCache");
const state = globalThis[CACHE_KEY] ??= { raw: {}, merged: null };

export function invalidatePricingCache() {
  state.raw = {};
  state.merged = null;
}

function getUserPricing() {
  if (state.raw.value && state.raw.expiresAt > Date.now()) return state.raw.value;
  if (!state.raw.pending) {
    invalidatePricingCache();
    const entry = state.raw;
    entry.pending = pricingKv.getAll().then((value) => {
      // An invalidation replaces the entry, so a stale read cannot refill it.
      entry.value = value;
      entry.expiresAt = Date.now() + CACHE_TTL_MS;
      return value;
    }).finally(() => { entry.pending = null; });
  }
  return state.raw.pending;
}

export async function getPricing() {
  const snapshot = getUserPricing();
  const entry = state.raw;
  if (state.merged) return state.merged;

  const userPricing = structuredClone(await snapshot);
  const merged = {};

  for (const [provider, models] of Object.entries(PROVIDER_PRICING)) {
    merged[provider] = { ...models };
    if (userPricing[provider]) {
      for (const [model, pricing] of Object.entries(userPricing[provider])) {
        merged[provider][model] = merged[provider][model]
          ? { ...merged[provider][model], ...pricing }
          : pricing;
      }
    }
  }

  for (const [provider, models] of Object.entries(userPricing)) {
    if (!merged[provider]) {
      merged[provider] = { ...models };
    } else {
      for (const [model, pricing] of Object.entries(models)) {
        if (!merged[provider][model]) merged[provider][model] = pricing;
      }
    }
  }

  if (state.raw === entry) state.merged = merged;
  return merged;
}

export async function getPricingForModel(provider, model) {
  if (!model) return null;
  const userPricing = await getUserPricing();
  if (provider && userPricing[provider]?.[model]) return structuredClone(userPricing[provider][model]);
  return resolveConst(provider, model);
}

// Atomic merge inside transaction (per-provider read-modify-write)
export async function updatePricing(pricingData) {
  const db = await getAdapter();
  db.transaction(() => {
    for (const [provider, models] of Object.entries(pricingData)) {
      const row = db.get(`SELECT value FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
      const current = row ? (parseJson(row.value, {}) || {}) : {};
      const merged = { ...current };
      for (const [model, pricing] of Object.entries(models)) {
        merged[model] = pricing;
      }
      db.run(
        `INSERT INTO kv(scope, key, value) VALUES('pricing', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
        [provider, stringifyJson(merged)]
      );
    }
  });
  invalidatePricingCache();
  return await pricingKv.getAll();
}

export async function resetPricing(provider, model) {
  if (!provider) return await pricingKv.getAll();
  const db = await getAdapter();
  db.transaction(() => {
    if (!model) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
      return;
    }
    const row = db.get(`SELECT value FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
    const current = row ? (parseJson(row.value, {}) || {}) : {};
    delete current[model];
    if (Object.keys(current).length === 0) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
    } else {
      db.run(
        `INSERT INTO kv(scope, key, value) VALUES('pricing', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
        [provider, stringifyJson(current)]
      );
    }
  });
  invalidatePricingCache();
  return await pricingKv.getAll();
}

export async function resetAllPricing() {
  await pricingKv.clear();
  invalidatePricingCache();
  return {};
}
