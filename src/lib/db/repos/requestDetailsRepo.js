import { getShutdownHooks } from "../../shutdownHooks.js";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

const DEFAULT_MAX_RECORDS = 200;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const DEFAULT_MAX_JSON_SIZE = 5 * 1024;
const CONFIG_CACHE_TTL_MS = 5000;

let cachedConfig = null;
let cachedConfigTs = 0;

export async function getObservabilityConfig() {
  if (cachedConfig && (Date.now() - cachedConfigTs) < CONFIG_CACHE_TTL_MS) return cachedConfig;
  try {
    const { getSettings } = await import("./settingsRepo.js");
    const settings = await getSettings();
    const envRequestLogs = process.env.ENABLE_REQUEST_LOGS;
    if (envRequestLogs !== undefined) {
      const enabled = envRequestLogs.toLowerCase() === "true";
      cachedConfig = {
        enabled,
        maxRecords: settings.observabilityMaxRecords || parseInt(process.env.OBSERVABILITY_MAX_RECORDS || String(DEFAULT_MAX_RECORDS), 10),
        batchSize: settings.observabilityBatchSize || parseInt(process.env.OBSERVABILITY_BATCH_SIZE || String(DEFAULT_BATCH_SIZE), 10),
        flushIntervalMs: settings.observabilityFlushIntervalMs || parseInt(process.env.OBSERVABILITY_FLUSH_INTERVAL_MS || String(DEFAULT_FLUSH_INTERVAL_MS), 10),
        maxJsonSize: (settings.observabilityMaxJsonSize || parseInt(process.env.OBSERVABILITY_MAX_JSON_SIZE || "5", 10)) * 1024,
      };
      cachedConfigTs = Date.now();
      return cachedConfig;
    }
    const envFallback = process.env.OBSERVABILITY_ENABLED !== "false";
    const uiFlag = typeof settings.enableObservability === "boolean";
    const enabled = uiFlag
      ? settings.enableObservability
      : envFallback;

    cachedConfig = {
      enabled,
      maxRecords: settings.observabilityMaxRecords || parseInt(process.env.OBSERVABILITY_MAX_RECORDS || String(DEFAULT_MAX_RECORDS), 10),
      batchSize: settings.observabilityBatchSize || parseInt(process.env.OBSERVABILITY_BATCH_SIZE || String(DEFAULT_BATCH_SIZE), 10),
      flushIntervalMs: settings.observabilityFlushIntervalMs || parseInt(process.env.OBSERVABILITY_FLUSH_INTERVAL_MS || String(DEFAULT_FLUSH_INTERVAL_MS), 10),
      maxJsonSize: (settings.observabilityMaxJsonSize || parseInt(process.env.OBSERVABILITY_MAX_JSON_SIZE || "5", 10)) * 1024,
    };
  } catch {
    cachedConfig = {
      enabled: false,
      maxRecords: DEFAULT_MAX_RECORDS,
      batchSize: DEFAULT_BATCH_SIZE,
      flushIntervalMs: DEFAULT_FLUSH_INTERVAL_MS,
      maxJsonSize: DEFAULT_MAX_JSON_SIZE,
    };
  }
  cachedConfigTs = Date.now();
  return cachedConfig;
}

let writeBuffer = [];
let flushTimer = null;
let flushPromise = null;
const pendingSaves = new Set();

const SENSITIVE_HEADER_PARTS = ["authorization", "x-api-key", "cookie", "token", "api-key"];
const isSensitiveHeader = (name) => {
  const normalized = name.toLowerCase();
  return SENSITIVE_HEADER_PARTS.some((part) => normalized.includes(part));
};

function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== "object") return {};
  const sanitized = { ...headers };
  for (const key of Object.keys(sanitized)) {
    if (isSensitiveHeader(key)) delete sanitized[key];
  }
  return sanitized;
}

export const __test__ = { sanitizeHeaders };

function generateDetailId(model) {
  const timestamp = new Date().toISOString();
  const random = Math.random().toString(36).substring(2, 8);
  const modelPart = model ? model.replace(/[^a-zA-Z0-9-]/g, "-") : "unknown";
  return `${timestamp}-${random}-${modelPart}`;
}

// Build a plain snapshot before enqueueing. Check the JSON size during the
// walk so a huge string/array never reaches JSON.stringify, even indirectly via
// a getter or toJSON hook. Oversize fields contain no raw prefix to leak.
function boundDetailField(value, maxSize) {
  let remaining = Math.min(64 * 1024, Number.isFinite(maxSize) && maxSize > 0 ? maxSize : DEFAULT_MAX_JSON_SIZE);
  const oversized = Symbol();
  const charge = (n) => {
    remaining -= n;
    if (remaining < 0) throw oversized;
  };
  const chargeString = (text) => {
    charge(text.length + 2); // Minimum length including quotes.
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      // Conservative for controls and surrogate pairs, including lone surrogates.
      if (code < 32 || (code >= 0xd800 && code <= 0xdfff)) charge(5);
      else if (code === 34 || code === 92) charge(1);
    }
  };
  const snapshot = (item, depth, headerValues = false) => {
    if (depth > 16) throw oversized;
    if (typeof item === "string") { chargeString(item); return item; }
    if (typeof item === "number") { charge(String(Number.isFinite(item) ? item : null).length); return item; }
    if (typeof item === "boolean") { charge(item ? 4 : 5); return item; }
    if (!item || typeof item !== "object") { charge(4); return null; }
    if (Array.isArray(item)) {
      charge(2 + Math.max(0, item.length - 1));
      const result = [];
      for (let i = 0; i < item.length; i++) {
        result.push(snapshot(Object.getOwnPropertyDescriptor(item, i)?.value, depth + 1));
      }
      return result;
    }
    charge(2);
    const result = Object.create(null);
    let first = true;
    for (const key in item) {
      if (!Object.hasOwn(item, key)) continue;
      chargeString(key); // Redacted/ignored keys also consume the work budget.
      if (headerValues && isSensitiveHeader(key)) continue;
      const property = Object.getOwnPropertyDescriptor(item, key);
      if (!property || !("value" in property) || property.value === undefined || typeof property.value === "function") continue;
      charge(first ? 1 : 2); // Colon and optional comma.
      first = false;
      result[key] = snapshot(property.value, depth + 1, key.toLowerCase() === "headers");
    }
    return result;
  };
  try { return snapshot(value || {}, 0); } catch (error) {
    if (error !== oversized) throw error;
    return { _truncated: true };
  }
}

function flushToDatabase() {
  if (flushPromise) return flushPromise;
  if (writeBuffer.length === 0) return Promise.resolve();
  flushPromise = writeDetails().finally(() => { flushPromise = null; });
  return flushPromise;
}

async function writeDetails() {
  try {
    // Drain entire buffer (loop in case more pushed during await)
    while (writeBuffer.length > 0) {
      const items = writeBuffer.splice(0, writeBuffer.length);
      const db = await getAdapter();
      const config = await getObservabilityConfig();

      db.transaction(() => {
        for (const item of items) {
          if (!item.id) item.id = generateDetailId(item.model);
          if (!item.timestamp) item.timestamp = new Date().toISOString();

          const record = {
            id: item.id,
            provider: item.provider || null,
            model: item.model || null,
            connectionId: item.connectionId || null,
            timestamp: item.timestamp,
            status: item.status || null,
            latency: item.latency || {},
            tokens: item.tokens || {},
            request: item.request,
            providerRequest: item.providerRequest,
            providerResponse: item.providerResponse,
            response: item.response,
          };

          db.run(
            `INSERT INTO requestDetails(id, timestamp, provider, model, connectionId, status, data) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET timestamp = excluded.timestamp, provider = excluded.provider, model = excluded.model, connectionId = excluded.connectionId, status = excluded.status, data = excluded.data`,
            [record.id, record.timestamp, record.provider, record.model, record.connectionId, record.status, stringifyJson(record)]
          );
        }

        const cnt = db.get(`SELECT COUNT(*) as c FROM requestDetails`);
        if (cnt && cnt.c > config.maxRecords) {
          db.run(
            `DELETE FROM requestDetails WHERE id IN (SELECT id FROM requestDetails ORDER BY timestamp ASC LIMIT ?)`,
            [cnt.c - config.maxRecords]
          );
        }
      });
    }
  } catch (e) {
    console.error("[requestDetailsRepo] Batch write failed:", e);
    throw e;
  }
}

export function saveRequestDetail(detail) {
  const pending = queueRequestDetail(detail);
  pendingSaves.add(pending);
  const done = () => pendingSaves.delete(pending);
  pending.then(done, done);
  return pending;
}

async function queueRequestDetail(detail) {
  const config = await getObservabilityConfig();
  if (!config.enabled) {return;}

  const { id, provider, model, connectionId, timestamp, status } = detail;
  const bounded = {
    id, provider, model, connectionId, timestamp, status,
    latency: boundDetailField(detail.latency, config.maxJsonSize),
    tokens: boundDetailField(detail.tokens, config.maxJsonSize),
    request: boundDetailField(detail.request, config.maxJsonSize),
    providerRequest: boundDetailField(detail.providerRequest, config.maxJsonSize),
    providerResponse: boundDetailField(detail.providerResponse, config.maxJsonSize),
    response: boundDetailField(detail.response, config.maxJsonSize),
  };
  writeBuffer.push(bounded);

  // Trigger immediate flush if batch threshold reached.
  // flushToDatabase() drains entire buffer in a loop, so all pushes during await are persisted.
  if (writeBuffer.length >= config.batchSize) {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    flushToDatabase().catch((e) => console.error("[requestDetailsRepo] flush err:", e));
  } else if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushToDatabase().catch(() => {});
    }, config.flushIntervalMs);
  }
}

export async function getRequestDetails(filter = {}) {
  const db = await getAdapter();
  const conds = [];
  const params = [];

  if (filter.provider) { conds.push("provider = ?"); params.push(filter.provider); }
  if (filter.model) { conds.push("model = ?"); params.push(filter.model); }
  if (filter.connectionId) { conds.push("connectionId = ?"); params.push(filter.connectionId); }
  if (filter.status) { conds.push("status = ?"); params.push(filter.status); }
  if (filter.startDate) { conds.push("timestamp >= ?"); params.push(new Date(filter.startDate).toISOString()); }
  if (filter.endDate) { conds.push("timestamp <= ?"); params.push(new Date(filter.endDate).toISOString()); }

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const cntRow = db.get(`SELECT COUNT(*) as c FROM requestDetails ${where}`, params);
  const totalItems = cntRow ? cntRow.c : 0;

  const page = filter.page || 1;
  const pageSize = filter.pageSize || 50;
  const totalPages = Math.ceil(totalItems / pageSize);
  const offset = (page - 1) * pageSize;

  const rows = db.all(
    `SELECT data FROM requestDetails ${where} ORDER BY timestamp DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );
  const details = rows.map((r) => parseJson(r.data, {}));

  return {
    details,
    pagination: { page, pageSize, totalItems, totalPages, hasNext: page < totalPages, hasPrev: page > 1 },
  };
}

export async function getDistinctProviders() {
  const db = await getAdapter();
  const rows = db.all(`SELECT DISTINCT provider FROM requestDetails WHERE provider IS NOT NULL ORDER BY provider ASC`);
  return rows.map((r) => r.provider);
}

export async function getRequestDetailById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT data FROM requestDetails WHERE id = ?`, [id]);
  return row ? parseJson(row.data, null) : null;
}

async function flushRequestDetails() {
  // Some terminal callbacks fire-and-forget the async config lookup before enqueueing.
  await Promise.all([...pendingSaves]);
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  await flushToDatabase();
}

getShutdownHooks().flush.add(flushRequestDetails);
