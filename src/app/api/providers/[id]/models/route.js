import { NextResponse } from "next/server";
import { getProviderConnectionById } from "@/models";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { hasRetainedModelFetcher, resolveRetainedModels } from "open-sse/services/retainedModels.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { updateProviderCredentials } from "@/sse/services/tokenRefresh";

/**
 * GET /api/providers/[id]/models - Get models list from provider
 *
 * Retained providers use their existing live catalog where supported; other
 * providers keep their static registry catalog. All live calls honor the
 * connection's resolved proxy policy.
 */
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const connection = await getProviderConnectionById(id);

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    const provider = connection.provider;
    const needsLiveFetch = provider === "kiro" || hasRetainedModelFetcher(provider)
      || isOpenAICompatibleProvider(provider) || isAnthropicCompatibleProvider(provider);
    const proxyOptions = needsLiveFetch
      ? await resolveConnectionProxyConfig(connection.providerSpecificData || {})
      : null;

    if (isOpenAICompatibleProvider(provider)) {
      const baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for OpenAI compatible provider" }, { status: 400 });
      }
      const url = `${baseUrl.replace(/\/$/, "")}/models`;
      const response = await proxyAwareFetch(url, {
        method: "GET",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${connection.apiKey}` },
        signal: request?.signal,
      }, proxyOptions);
      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${provider}:`, errorText);
        return NextResponse.json({ error: `Failed to fetch models: ${response.status}` }, { status: response.status });
      }
      const data = await response.json();
      return NextResponse.json({ provider, connectionId: id, models: data.data || data.models || [] });
    }

    if (isAnthropicCompatibleProvider(provider)) {
      let baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for Anthropic compatible provider" }, { status: 400 });
      }
      baseUrl = baseUrl.replace(/\/$/, "");
      if (baseUrl.endsWith("/messages")) baseUrl = baseUrl.slice(0, -9);
      const response = await proxyAwareFetch(`${baseUrl}/models`, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": connection.apiKey,
          "anthropic-version": "2023-06-01",
          "Authorization": `Bearer ${connection.apiKey}`,
        },
        signal: request?.signal,
      }, proxyOptions);
      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${provider}:`, errorText);
        return NextResponse.json({ error: `Failed to fetch models: ${response.status}` }, { status: response.status });
      }
      const data = await response.json();
      return NextResponse.json({ provider, connectionId: id, models: data.data || data.models || [] });
    }

    let warning;
    if (provider === "kiro") {
      const live = await resolveKiroModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
        refreshToken: connection.refreshToken,
        providerSpecificData: connection.providerSpecificData || {},
      }, {
        log: console,
        signal: request?.signal,
        proxyOptions,
        onCredentialsRefreshed: async (refreshed) => {
          await updateProviderCredentials(connection.id, {
            accessToken: refreshed.accessToken,
            refreshToken: refreshed.refreshToken || connection.refreshToken,
            expiresIn: refreshed.expiresIn,
            providerSpecificData: refreshed.providerSpecificData,
            existingProviderSpecificData: connection.providerSpecificData || {},
          });
        },
      });
      if (live?.models?.length) {
        return NextResponse.json({ provider, connectionId: id, models: live.models });
      }
      warning = "Kiro returned no models; falling back to static catalog.";
    } else if (hasRetainedModelFetcher(provider)) {
      try {
        const live = await resolveRetainedModels(connection, { proxyOptions, signal: request?.signal });
        if (live?.models?.length) {
          return NextResponse.json({ provider, connectionId: id, models: live.models });
        }
        warning = "Provider returned no models; falling back to static catalog.";
      } catch (error) {
        // Keep the existing keyed-provider endpoint error contract. Never retry
        // directly after a proxy-policy or upstream failure.
        return NextResponse.json({ error: `Failed to fetch models${error.status ? `: ${error.status}` : ""}` }, { status: error.status || 502 });
      }
    }

    const models = getModelsByProviderId(provider);
    if (models.length === 0) {
      return NextResponse.json({ error: `Provider ${provider} does not support models listing` }, { status: 400 });
    }
    return NextResponse.json({
      provider,
      connectionId: id,
      models: models.map((m) => ({ id: m.id, name: m.name || m.id })),
      ...(warning ? { warning } : {}),
    });
  } catch (error) {
    console.log("Error fetching provider models:", error);
    return NextResponse.json({ error: "Failed to fetch models" }, { status: 500 });
  }
}
