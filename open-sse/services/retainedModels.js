import REGISTRY from "../providers/registry/index.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";

// Only retained providers with an existing catalog endpoint. Never derive an
// upstream host from a connection record or resurrect removed provider fetchers.
const LIVE_IDS = new Set([
  "openrouter", "kilocode", "opencode", "opencode-go", "opencode-zen",
  "fireworks", "cerebras", "ollama", "nvidia",
]);
const ENTRIES = new Map(REGISTRY.filter((entry) => LIVE_IDS.has(entry.id)).map((entry) => [entry.id, entry]));
const NON_CHAT_KINDS = new Set(["embedding", "rerank", "image", "video", "audio", "tts", "stt", "systemone", "webSearch", "webFetch"]);

export function hasRetainedModelFetcher(provider) {
  return ENTRIES.has(provider);
}

function isChatModel(model, id) {
  if (NON_CHAT_KINDS.has(model.kind) || NON_CHAT_KINDS.has(model.type)) return false;
  const outputs = model.architecture?.output_modalities || model.output_modalities;
  if (Array.isArray(outputs) && outputs.length && !outputs.includes("text")) return false;
  // Some catalogs omit modality metadata for dedicated non-chat models.
  return !/(?:^|[\/:_.-])(?:embed(?:ding)?s?|rerank(?:er)?|whisper|tts|stt|dall-e|flux|stable-diffusion|imagen|veo)(?:$|[\/:_.-])/i.test(id);
}

/** Resolve a retained OpenAI/Ollama-shaped catalog with the caller's proxy policy. */
export async function resolveRetainedModels(connection, options = {}) {
  const entry = ENTRIES.get(connection?.provider);
  if (!entry) return null;
  const url = entry.modelsFetcher?.url || entry.transport?.validateUrl;
  if (!url) return null;
  const token = connection.accessToken || connection.apiKey;
  if (!entry.noAuth && !entry.transport?.noAuth && !token) return null;

  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (entry.id === "kilocode" && connection.providerSpecificData?.orgId) {
    headers["X-Kilocode-OrganizationID"] = connection.providerSpecificData.orgId;
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort(options.signal.reason);
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener?.("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort("timeout"), 5000);
  try {
    const response = await proxyAwareFetch(url, {
      method: "GET",
      headers,
      signal: controller.signal,
      cache: "no-store",
    }, options.proxyOptions);
    if (!response.ok) {
      const error = new Error(`Failed to fetch models: ${response.status}`);
      error.status = response.status;
      throw error;
    }
    const data = await response.json();
    const raw = Array.isArray(data) ? data : (data?.data || data?.models || data?.results || []);
    if (!Array.isArray(raw)) return { models: [] };
    const seen = new Set();
    const models = [];
    for (const model of raw) {
      if (!model || typeof model !== "object") continue;
      const id = model.id || model.name || model.model;
      if (typeof id !== "string" || !id.trim() || seen.has(id) || !isChatModel(model, id)) continue;
      if (entry.id === "opencode") {
        const knownFree = entry.models?.some((known) => known.id === id);
        const pricing = model.pricing;
        const freePricing = pricing && pricing.prompt != null && pricing.completion != null
          && Number(pricing.prompt) === 0 && Number(pricing.completion) === 0;
        if (!knownFree && !/-free$/i.test(id) && !freePricing) continue;
      }
      seen.add(id);
      models.push({ ...model, id, name: model.name || model.display_name || id });
    }
    return { models };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener?.("abort", onAbort);
  }
}
