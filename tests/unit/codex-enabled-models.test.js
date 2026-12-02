import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ list: vi.fn(), proxy: vi.fn() }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.list,
  getSettings: async () => ({}),
}));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: mocks.proxy }));
import { getProviderCredentials } from "../../src/sse/services/auth.js";

beforeEach(() => { vi.resetAllMocks(); mocks.proxy.mockResolvedValue({ source: "none" }); });
const row = (id, enabledModels) => ({ id, providerSpecificData: { enabledModels } });

it.each([undefined, [], ["gpt-6-sol[1m]"]])("allows unset, empty, or exact Codex eligibility: %j", async enabledModels => {
  mocks.list.mockResolvedValue([row("eligible", enabledModels)]);
  expect(await getProviderCredentials("cx", null, "gpt-6-sol", { requestedModel: "gpt-6-sol[1m]" }))
    .toMatchObject({ connectionId: "eligible" });
  expect(mocks.list).toHaveBeenCalledWith({ provider: "codex", isActive: true });
});

it("filters exact Codex variant before resolving credentials and retains the other providers' behavior", async () => {
  mocks.list.mockResolvedValue([row("wrong", ["gpt-6-sol"]), row("right", ["gpt-6-sol[1m]"])]);
  expect(await getProviderCredentials("codex", null, "gpt-6-sol", { requestedModel: "gpt-6-sol[1m]" }))
    .toMatchObject({ connectionId: "right" });
  expect(await getProviderCredentials("codex", new Set(["right"]), "gpt-6-sol", { requestedModel: "gpt-6-sol[1m]" })).toBeNull();
  expect(await getProviderCredentials("glm", null, "gpt-6-sol", { requestedModel: "different" }))
    .toMatchObject({ connectionId: "wrong" });
  expect(mocks.proxy).toHaveBeenCalledTimes(2);
});
