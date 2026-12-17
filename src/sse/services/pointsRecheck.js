// Wallet re-check for connections locked because their AutoClaw wallet ran out of points.
//
// "429 Insufficient points" is not a rate limit: the wallet is empty, the upstream reports
// no reset time, and it only clears when points are granted again. markAccountUnavailable()
// locks such a connection account-wide for an hour and stamps `pointsRecheckAt`; this job
// probes the wallet on that schedule and
//   - clears the lock as soon as the balance is positive,
//   - pushes the lock out by another hour (and re-checks in 30 minutes) while it is empty,
//   - keeps the lock untouched when the probe itself fails — a network blip must not be
//     read as "still empty", or one bad minute would keep the account out for hours,
//   - flags a dead credential for re-login instead of probing it forever.
//
// Fail-open everywhere: a tick error never kills the interval.

import * as log from "../utils/logger.js";
import { POINTS_EXHAUSTED_COOLDOWN_MS, POINTS_RECHECK_MS } from "../../../open-sse/config/errorConfig.js";

const DEFAULT_INTERVAL_MS = 60 * 1000;
const INITIAL_DELAY_MS = 30 * 1000;
const PROVIDERS = new Set(["autoclaw"]);

let started = false;
let intervalHandle = null;
let initialTimeoutHandle = null;
let tickRunning = false;
let activeScheduledTick;
let schedulerGeneration = 0;

function isNonServerRuntime() {
  if (typeof window !== "undefined") return true;
  const phase = process.env.NEXT_PHASE || "";
  if (phase === "phase-production-build" || phase === "phase-export" || phase === "phase-static") {
    return true;
  }
  return process.env.NEXT_RUNTIME === "edge";
}

function isTruthyEnv(value) {
  if (value == null || value === "") return false;
  const v = String(value).trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** Connections whose wallet is due for a probe. Pure, so it is testable on its own. */
export function selectConnectionsNeedingPointsCheck(connections, nowMs = Date.now()) {
  if (!Array.isArray(connections)) return [];
  return connections.filter((conn) => {
    if (!conn || !PROVIDERS.has(String(conn.provider || "").toLowerCase())) return false;
    if (!conn.pointsExhaustedUntil) return false;
    const due = conn.pointsRecheckAt ? new Date(conn.pointsRecheckAt).getTime() : 0;
    return Number.isFinite(due) && due <= nowMs;
  });
}

function tokenOf(conn) {
  return String(conn?.accessToken || conn?.providerSpecificData?.accessToken || "").trim();
}

/**
 * Probe one connection and apply the outcome.
 * @returns {Promise<"cleared"|"extended"|"kept"|"relogin"|"skipped">}
 */
export async function recheckPointsForConnection(conn, deps = {}) {
  const usage = deps.getAutoClawUsage
    || (await import("../../../open-sse/services/usage/autoclaw.js")).getAutoClawUsage;
  const update = deps.updateProviderConnection
    || (await import("../../lib/db/repos/connectionsRepo.js")).updateProviderConnection;
  const del = deps.deleteProviderConnection
    || (await import("../../lib/db/repos/connectionsRepo.js")).deleteProviderConnection;

  const token = tokenOf(conn);
  if (!token) return "skipped";

  const now = Date.now();
  const later = (ms) => new Date(now + ms).toISOString();

  let result;
  try {
    result = await usage(token);
  } catch (err) {
    // Probe failed: say nothing about the wallet. Try again next round, keep the lock.
    log.warn("POINTS_RECHECK", "wallet probe failed (lock kept)", {
      id: conn.id, provider: conn.provider, error: err?.message ?? String(err),
    });
    await update(conn.id, { pointsRecheckAt: later(POINTS_RECHECK_MS) });
    return "kept";
  }

  const message = String(result?.message || "");
  if (/credential invalid or expired/i.test(message)) {
    // Re-login is the only cure; probing it forever would hide the real cause.
    log.warn("POINTS_RECHECK", "credential dead, flagging re-login", {
      id: conn.id, provider: conn.provider,
    });
    await update(conn.id, { pointsRecheckAt: null, testStatus: "unavailable", needsRelogin: true });
    return "relogin";
  }

  const total = Number(result?.quotas?.Credit?.total);
  if (Number.isFinite(total) && total > 0) {
    await update(conn.id, {
      modelLock___all: null,
      pointsExhaustedUntil: null,
      pointsRecheckAt: null,
      pointsExhaustedStrikes: 0,
      testStatus: "active",
      lastError: null,
      errorCode: null,
      backoffLevel: 0,
    });
    log.info("POINTS_RECHECK", "wallet refilled, account back in rotation", {
      id: conn.id, provider: conn.provider, points: total,
    });
    return "cleared";
  }

  if (Number.isFinite(total)) {
    // Wallet still empty after another recheck cycle: count the strike. After
    // 4 consecutive empty checks (>= 4 hours of emptiness) the account is
    // worthless — remove it from the pool instead of extending locks forever.
    const strikes = (conn.pointsExhaustedStrikes || 0) + 1;
    if (strikes >= 4) {
      await del(conn.id);
      log.warn("POINTS_RECHECK", "wallet empty for 4+ consecutive checks, connection deleted", {
        id: conn.id, provider: conn.provider,
      });
      return "deleted";
    }
    await update(conn.id, {
      modelLock___all: later(POINTS_EXHAUSTED_COOLDOWN_MS),
      pointsExhaustedUntil: later(POINTS_EXHAUSTED_COOLDOWN_MS),
      pointsRecheckAt: later(POINTS_RECHECK_MS),
      pointsExhaustedStrikes: strikes,
    });
    log.info("POINTS_RECHECK", "wallet still empty, lock extended", {
      id: conn.id, provider: conn.provider, until: later(POINTS_EXHAUSTED_COOLDOWN_MS), strikes,
    });
    return "extended";
  }

  // Unreadable answer: treat like a failed probe, never like "empty".
  log.warn("POINTS_RECHECK", "wallet answer unreadable (lock kept)", {
    id: conn.id, provider: conn.provider, message: message || "(no message)",
  });
  await update(conn.id, { pointsRecheckAt: later(POINTS_RECHECK_MS) });
  return "kept";
}

/** One scheduler tick. */
export async function runPointsRecheckTick(deps = {}) {
  if (tickRunning) return;
  tickRunning = true;
  try {
    const load = deps.loadConnections
      || (async () => (await import("../../lib/db/repos/connectionsRepo.js")).getProviderConnections({}));
    const connections = await load();
    const due = selectConnectionsNeedingPointsCheck(connections, Date.now());
    if (due.length === 0) {
      if (process.env.POINTS_RECHECK_VERBOSE) {
        console.log(`[PointsRecheck] scan: ${connections?.length || 0} connections, none due`);
      }
      return;
    }
    console.log(`[PointsRecheck] probing ${due.length} connection(s) whose wallet is due`);

    for (const conn of due) {
      if (deps.shouldStop?.()) break;
      try {
        await recheckPointsForConnection(conn, deps);
      } catch (err) {
        log.warn("POINTS_RECHECK", "per-connection check failed (swallowed)", {
          id: conn?.id, error: err?.message ?? String(err),
        });
      }
    }
  } catch (err) {
    log.warn("POINTS_RECHECK", "tick failed (swallowed)", { error: err?.message ?? String(err) });
  } finally {
    tickRunning = false;
  }
}

/** Start the interval. Idempotent. */
export function startPointsRecheck({ intervalMs } = {}) {
  if (started) return false;
  // Two module instances can exist in one server: the bundled one that instrumentation
  // loads and the one a route's graph loads. Both would keep their own interval and probe
  // every wallet twice, so the guard lives on the process, not on the module.
  if (globalThis.__pointsRecheckStarted) return false;
  if (isTruthyEnv(process.env.DISABLE_POINTS_RECHECK)) return false;
  if (isNonServerRuntime()) return false;

  started = true;
  globalThis.__pointsRecheckStarted = true;
  const period = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : DEFAULT_INTERVAL_MS;
  const generation = ++schedulerGeneration;
  const safeTick = () => {
    if (activeScheduledTick || generation !== schedulerGeneration) return;
    activeScheduledTick = runPointsRecheckTick({ shouldStop: () => generation !== schedulerGeneration }).catch((err) => {
      log.warn("POINTS_RECHECK", "unhandled tick rejection (swallowed)", {
        error: err?.message ?? String(err),
      }).finally(() => { activeScheduledTick = null; });
    });
  };

  initialTimeoutHandle = setTimeout(safeTick, INITIAL_DELAY_MS);
  if (initialTimeoutHandle.unref) initialTimeoutHandle.unref();
  intervalHandle = setInterval(safeTick, period);
  if (intervalHandle.unref) intervalHandle.unref();
  console.log(`[PointsRecheck] scheduler started (every ${Math.round(period / 1000)}s)`);
  return true;
}

export function stopPointsRecheck() {
  schedulerGeneration++;
  if (initialTimeoutHandle) {
    clearTimeout(initialTimeoutHandle);
    initialTimeoutHandle = null;
  }
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
  started = false;
  globalThis.__pointsRecheckStarted = false;
  return activeScheduledTick;
}
