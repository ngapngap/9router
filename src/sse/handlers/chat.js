import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { getSettings, getProviderConnectionById, getApiKeyByKey } from "@/lib/localDb";
import { hasTrustedPipeHeaders } from "@/lib/auth/trustedPeer.js";
import { classifyPipeFailure, pipeResolveAllowed, tryPipeAttempt } from "@/lib/goPipe/policy.js";
import { pipeAttempts } from "@/lib/goPipe/attempts.mjs";
import { installLiveOutboundSettings, resolveCanaryCredentials, verifyAutoClawRefreshRoutes } from "@/lib/goPipe/egress.js";
import { extractClientApiKey } from "../services/keyAccess.js";
import { getExecutor } from "open-sse/executors/index.js";
import { withCredentialRefreshLock } from "open-sse/services/oauthCredentialManager.js";
import { ensureOutboundProxyInitialized } from "@/lib/network/initOutboundProxy";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy } from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken, shouldRefreshCredentials } from "../services/tokenRefresh.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { getKeyAccessContext, enforceKeyAccess, filterAdapterModels } from "../services/keyAccess.js";

/**
 * Statuses that mean "this account cannot serve this model at all" rather than
 * "wait and retry": no points left (402) or a plan that excludes the model (403).
 * They are passed through instead of being flattened to 503, so the caller does
 * not sit in a retry loop against an account that will never answer.
 */
const ACCOUNT_REFUSAL_STATUSES = new Set([HTTP_STATUS.PAYMENT_REQUIRED, HTTP_STATUS.FORBIDDEN]);
const isAccountRefusal = (status) => ACCOUNT_REFUSAL_STATUSES.has(Number(status));

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  const canaryPeer = hasTrustedPipeHeaders(request);
  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries([...request.headers].filter(([name]) => !canaryPeer || !name.startsWith("x-9r-")))
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: modelStr, contextMarker } = stripModelContextMarker(canaryPeer ? body?.model : body.model);
  if (contextMarker) body.model = modelStr;

  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (canaryPeer) {
    try { installLiveOutboundSettings(settings); } catch {
      return errorResponse(503, "Outbound proxy policy unavailable");
    }
  }

  if (!modelStr) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Per-key access control: a restricted key may call only its listed combos and
  // models. Checked once on the requested target, before bypass, combo expansion
  // and any credential lookup; an allowed combo grants the members it routes to.
  const keyAccess = await getKeyAccessContext(request);
  const keyAccessDenied = await enforceKeyAccess(keyAccess, modelStr);
  if (keyAccessDenied) return keyAccessDenied;

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  // The deferred startup task may not have loaded outbound policy yet.
  if (!await ensureOutboundProxyInitialized()) {
    return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, "Outbound proxy policy unavailable");
  }

  const requiredCapabilities = detectRequiredCapabilities(body);

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr);
  if (comboModels) {
    // Check for combo-specific strategy first, fallback to global
    const comboStrategies = settings.comboStrategies || {};
    const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
    const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";
    const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, settings), comboModels);
    const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
      return handleFusionChat({
        body,
        models: comboModels,
        handleSingleModel: (b, m, isPanel) => {
          let cleanRawReq = clientRawRequest;
          if (isPanel && clientRawRequest) {
            const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
            cleanRawReq = { ...clientRawRequest, body: cleanBody };
          }
          return handleSingleModelChat(b, m, cleanRawReq, request, apiKey);
        },
        log,
        comboName: modelStr,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
      });
    }

    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    return handleComboChat({
      body,
      models: augmentedModels,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit,
      sessionId,
    });
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const soloAugmented = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings), [modelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings)
    });
  }

  return handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, contextMarker, pipeResolveAllowed(request));
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, contextMarker = null, mayPipe = false) {
  const modelInfo = await getModelInfo(modelStr);

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      const chatSettings = await getSettings();
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const comboStrategy = comboSpecificStrategy || chatSettings.comboStrategy || "fallback";
      const requiredCapabilities = detectRequiredCapabilities(body);
      // Nested combo (a combo member that is itself a combo): the access decision
      // was made on the outer target; only drop adapter models the key may not call.
      const keyAccess = await getKeyAccessContext(request);
      const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, chatSettings), comboModels);
      const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: comboModels,
          handleSingleModel: (b, m, isPanel) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey);
          },
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      const nestedSession = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
      const nestedSessionId = nestedSession?.sessionId || null;
      log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      return handleComboChat({
        body,
        models: augmentedModels,
        handleSingleModel: withCapacityAdapterStripping(
          (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey),
          adapterAdded
        ),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        sessionId: nestedSessionId,
      });
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;
  const requestedModel = provider === "codex" && contextMarker ? `${model}[${contextMarker}]` : model;

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;

  const canary = !!request && hasTrustedPipeHeaders(request);
  const endpoint = request ? new URL(request.url).pathname : null;
  let pipe = null;
  const canaryEndpoint = ["/v1/chat/completions", "/api/v1/chat/completions", "/v1/responses", "/api/v1/responses"].includes(endpoint);
  if (mayPipe && canaryEndpoint && provider === "autoclaw" && body.stream === true) {
    const originalBytes = Buffer.byteLength(JSON.stringify(body));
    if (originalBytes <= 4 * 1024 * 1024) {
      const key = extractClientApiKey(request);
      const record = key && await getApiKeyByKey(key);
      pipe = { context: pipeAttempts.open(), endpoint, apiKeyId: record?.isActive ? record.id : null, originalBytes };
    }
  }
  const liveCredentials = async (credentials, executor, stream) => {
    const latest = credentials._connection ? await getProviderConnectionById(credentials.connectionId) : null;
    if (credentials._connection && (!latest?.isActive || latest.provider !== credentials._connection.provider)) throw new Error("Connection unavailable");
    const raw = latest ? { ...credentials, _connection: latest, providerSpecificData: latest.providerSpecificData || {} } : credentials;
    const url = executor?.buildUrl(model, stream, 0, raw);
    const resolved = await resolveCanaryCredentials(raw, await getSettings(), url);

    return resolved;
  };
  const readResult = async ({ credentials, signal, forceRefresh = false }) => {
    const executor = canary ? getExecutor(provider) : null;
    let refreshedCredentials = credentials;
    if (canary) {
      refreshedCredentials = await liveCredentials(credentials, executor, body.stream === true);
      signal?.throwIfAborted();
    }
    if (canary && provider === "autoclaw") {
      const normalize = (base, latest) => latest?.accessToken ? {
        ...base, accessToken: latest.accessToken, refreshToken: latest.refreshToken,
        expiresAt: latest.expiresAt, lastRefreshAt: latest.lastRefreshAt,
      } : base;
      refreshedCredentials = normalize(refreshedCredentials, refreshedCredentials._connection);
      if (forceRefresh || shouldRefreshCredentials(provider, refreshedCredentials)) {
        const current = refreshedCredentials;
        const next = await withCredentialRefreshLock(provider, current, async () => {
          const live = await liveCredentials(current, executor, body.stream === true);
          const latest = normalize(live, live._connection);
          signal?.throwIfAborted();
          if ((forceRefresh && latest.accessToken !== credentials.accessToken)
            || (!forceRefresh && !shouldRefreshCredentials(provider, latest))) return latest;
          const refreshRoute = verifyAutoClawRefreshRoutes(live.canaryProxyOptions);
          const update = await executor.refreshCredentials(latest, log, refreshRoute, signal);
          if (!update?.accessToken) return forceRefresh ? null : latest;
          const lastRefreshAt = new Date().toISOString();
          if (!await updateProviderCredentials(credentials.connectionId, { ...update, lastRefreshAt })) throw new Error("Refreshed credential could not be saved");
          return { ...latest, ...update, lastRefreshAt };
        });
        if (!next) return null;
        refreshedCredentials = { ...refreshedCredentials, ...next };
      }
    } else {
      refreshedCredentials = await checkAndRefreshToken(provider, refreshedCredentials, canary ? { proxyOptions: refreshedCredentials.canaryProxyOptions } : undefined);
    }
    signal?.throwIfAborted();

    // Use shared chatCore
    const chatSettings = await getSettings();
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    const result = await handleChatCore({
      body: { ...(pipe ? structuredClone(body) : body), model: `${provider}/${model}` },
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      requestSignal: canary ? signal : undefined,
      alreadyRefreshed: forceRefresh,
      beforeCanaryAttempt: canary ? async (executor, creds, stream, refreshing) => {
        const { canaryProxyOptions } = await liveCredentials(creds, executor, stream);
        if (provider === "autoclaw" && refreshing) return verifyAutoClawRefreshRoutes(canaryProxyOptions);
        return canaryProxyOptions;
      } : undefined,
      tryPipe: pipe ? (prepared) => tryPipeAttempt({ ...prepared, pipe: {
        ...pipe,
        // Bind this closure to this exact attempt and account. The mutable
        // account pool is never read using a caller-provided connection ID.
        decide: (report, context, canRetry, callbackSignal) => decide(report, context, canRetry, refreshedCredentials, forceRefresh, callbackSignal),
      } }) : undefined,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: chatSettings.customPrompt || "",
      providerThinking,
      // Per-provider user overrides (custom headers / connect timeout) from settings
      providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
      // Detect source format by endpoint + body
      sourceFormatOverride: endpoint ? detectFormatByEndpoint(endpoint, body) : null,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        const current = canary && credentials._connection ? await getProviderConnectionById(credentials.connectionId) : credentials;
        if (current) await clearAccountError(credentials.connectionId, current, model);
      }
    });

    return result;
  };

  const decide = async (report, context, canRetry, credentials, alreadyRefreshed, callbackSignal) => {
    const failure = classifyPipeFailure(report);
    if (failure.status === 406) {
      // A 406 is a prompt fingerprint refusal: surface the exact system
      // prompt the refused attempt sent so a new trigger can be rewritten.
      try {
        const executor = getExecutor(provider);
        console.error("[AutoClaw] 406 pipe system-prompt sent:", String(executor.__lastSystem || "").slice(0, 800));
      } catch { /* logging aid only */ }
    }
    if (failure.terminal) return { final: true, status: failure.status, message: failure.message };
    const signal = callbackSignal ? AbortSignal.any([context.controller.signal, callbackSignal]) : context.controller.signal;
    if (canRetry && failure.refresh && !alreadyRefreshed && credentials.refreshToken) {
      const next = await readResult({ credentials, signal, forceRefresh: true });
      if (next) {
        if (next.pipeFrame) return { frame: next.pipeFrame };
        if (next.success || next.noFallback) return { response: next.response, inline: next.success };
        // An inline retry reached a new upstream response; use that outcome,
        // never the previous auth response a second time.
        return { response: next.response };
      }
    }
    signal.throwIfAborted();
    const { shouldFallback } = await markAccountUnavailable(credentials.connectionId, failure.status, failure.message, provider, model);
    if (!canRetry || !shouldFallback) return { final: true, status: failure.status, message: failure.message };
    excludeConnectionIds.add(credentials.connectionId);
    lastError = failure.message;
    lastStatus = failure.status;
    const next = await route(signal, true);
    return next.pipeFrame ? { frame: next.pipeFrame } : { response: next.response, inline: next.success };
  };

  const route = async (signal, retry = false) => {
    while (true) {
      if (signal?.aborted) return { response: errorResponse(499, "Request aborted") };
      const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { requestedModel });
      // An unresolved route cannot be used for refresh or an upstream attempt.
      if (credentials?.proxyResolutionError) {
        return { response: errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, "Connection proxy policy unavailable") };
      }

      // All accounts unavailable
      if (!credentials || credentials.allRateLimited) {
        if (credentials?.allRateLimited) {
          const errorMsg = lastError || credentials.lastError || "Unavailable";
          // 503 says "try again later", which is right for a locked rate limit and wrong
          // for an account that cannot serve this at all (no points, plan excludes the
          // model): those are reported as 402 so the caller stops retrying in a loop.
          const status = isAccountRefusal(lastStatus) ? lastStatus : HTTP_STATUS.SERVICE_UNAVAILABLE;
          log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
          return { response: unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders) };
        }
        if (excludeConnectionIds.size === 0) {
          log.warn("AUTH", `No active credentials for provider: ${provider}`);
          return { response: errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`) };
        }
        log.warn("CHAT", "No more accounts available", { provider });
        return { response: errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders) };
      }

      let result;
      try { result = await readResult({ credentials, signal }); } catch (error) {
        if (!canary) throw error;
        return { response: errorResponse(signal?.aborted ? 499 : 503, "Outbound request unavailable") };
      }
      if (result.success || result.noFallback) return result;
      // A retry that has transitioned to inline Node owns that response. Never
      // serialise or redispatch the already-handled prompt after this transition.
      if (retry || signal?.aborted) return result;

      const shouldFallback = (await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, result.resetsAtMs)).shouldFallback;

      if (shouldFallback) {
        log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
        excludeConnectionIds.add(credentials.connectionId);
        lastError = result.error;
        lastStatus = result.status;
        lastHeaders = upstreamResponseHeaders(result.response?.headers);
        continue;
      }

      return result;
    }
  };
  return (await route(canary ? request.signal : undefined)).response;
}
