import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verifyDashboardAuthToken: vi.fn(),
  verifyDashboardPassword: vi.fn(),
  exportDb: vi.fn(),
}));

vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardAuthToken: mocks.verifyDashboardAuthToken,
  verifyDashboardPassword: mocks.verifyDashboardPassword,
}));
vi.mock("@/lib/localDb", () => ({ exportDb: mocks.exportDb }));

import { GET, POST } from "../../src/app/api/settings/database/export/route.js";

const password = "fixture-password";
const payload = { settings: { theme: "dark" } };
const publicHeaders = {
  host: "router.example.test",
  origin: "https://router.example.test",
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
};
const exportPath = "/api/settings/database/export";

function request({ method = "POST", headers = {}, body = JSON.stringify({ password }), token = "valid-jwt" } = {}) {
  const rawHeaders = new Headers({ ...publicHeaders, ...headers });
  for (const [name, value] of Object.entries(headers)) if (value === null) rawHeaders.delete(name);
  return Object.assign(new Request(`http://localhost:20128${exportPath}`, {
    method, headers: rawHeaders, body: method === "POST" ? body : null, duplex: "half",
  }), {
    cookies: { get: (name) => name === "auth_token" && token ? { value: token } : undefined },
  });
}

async function expectRejection(req, status, error) {
  const res = await POST(req);
  expect(res.status).toBe(status);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(await res.json()).toEqual({ error });
  expect(mocks.exportDb).not.toHaveBeenCalled();
}

describe("dashboard backup export transport capability", () => {
  const modeKey = Symbol.for("9router.databaseExportTransport");

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.verifyDashboardAuthToken.mockImplementation(async (token) => token === "valid-jwt");
  });

  afterEach(() => { delete globalThis[modeKey]; });

  it.each([false, true])("reports only the server-selected mode (%s)", async (usePost) => {
    globalThis[modeKey] = usePost;
    const res = await GET(request({ method: "GET", headers: { "x-9r-go-peer": "1", "x-export-mode": String(!usePost) } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ usePost });
    expect(mocks.verifyDashboardPassword).not.toHaveBeenCalled();
    expect(mocks.exportDb).not.toHaveBeenCalled();
  });

  it("does not select a transport when boot mode is unknown", async () => {
    const res = await GET(request({ method: "GET", headers: { "x-export-mode": "false" } }));
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "Database export mode unavailable" });
  });

  it("requires a session even for the non-secret capability", async () => {
    globalThis[modeKey] = false;
    const res = await GET(request({ method: "GET", token: null, headers: { "x-9r-cli-token": "legacy-cli-token" } }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
  });
});

describe("password-bearing dashboard backup export", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.verifyDashboardAuthToken.mockImplementation(async (token) => token === "valid-jwt");
    mocks.verifyDashboardPassword.mockImplementation(async (value) => value === password);
    mocks.exportDb.mockResolvedValue(payload);
  });

  it.each([
    { host: "router.example.test:443" },
    { host: "localhost:20128", origin: "http://localhost:20128" },
  ])("exports for the authenticated, same-origin browser (%o)", async (headers) => {
    const res = await POST(request({ headers }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual(payload);
    expect(mocks.verifyDashboardAuthToken).toHaveBeenCalledWith("valid-jwt");
    expect(mocks.verifyDashboardPassword).toHaveBeenCalledWith(password);
    expect(mocks.exportDb).toHaveBeenCalledOnce();
  });

  it.each([
    { origin: null },
    { origin: "null" },
    { origin: "https://other.example.test", "x-forwarded-host": "other.example.test" },
    { origin: "https://router.example.test:9443" },
    { origin: "https://router.example.test/path" },
    { origin: "http://router.example.test", "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
    { "sec-fetch-site": null },
    { host: null },
  ])("rejects ambiguous or foreign browser origin before authentication (%o)", async (headers) => {
    await expectRejection(request({ headers }), 403, "Invalid request origin");
    expect(mocks.verifyDashboardAuthToken).not.toHaveBeenCalled();
    expect(mocks.verifyDashboardPassword).not.toHaveBeenCalled();
  });

  it.each([null, "invalid-jwt"])("rejects reserved credentials without a valid dashboard JWT (%s)", async (token) => {
    await expectRejection(request({ token, headers: {
      "x-9r-cli-token": "legacy-cli-token",
      "x-9r-go-peer": "1",
      "x-9r-real-ip": "127.0.0.1",
      "x-9r-password": password,
    } }), 401, "Unauthorized");
    expect(mocks.verifyDashboardPassword).not.toHaveBeenCalled();
  });

  it("checks the body password rather than a legacy header", async () => {
    await expectRejection(request({ headers: { "x-9r-password": password }, body: '{"password":"wrong"}' }),
      401, "Invalid password");
    expect(mocks.verifyDashboardPassword).toHaveBeenCalledWith("wrong");
  });

  it.each([
    { body: null, status: 400, error: "Invalid request body" },
    { body: `{"password":"${password}`, status: 400, error: "Invalid request body" },
    { body: '{"password":123}', status: 400, error: "Invalid request body" },
    { body: '{"password":"fixture-password","settings":{}}', status: 400, error: "Invalid request body" },
    { headers: { "content-type": "text/plain" }, status: 415, error: "Expected a JSON request body" },
    { headers: { "content-length": "4097" }, status: 413, error: "Request body too large" },
  ])("rejects invalid input before password checking (%o)", async ({ status, error, ...options }) => {
    await expectRejection(request(options), status, error);
    expect(mocks.verifyDashboardPassword).not.toHaveBeenCalled();
  });

  it.each([{}, { "content-length": "10" }])("caps actual bytes without trusting announced length (%o)", async (headers) => {
    const chunks = [new Uint8Array(2000), new Uint8Array(2097)];
    const cancel = vi.fn();
    const body = new ReadableStream({
      pull(controller) {
        if (chunks.length) controller.enqueue(chunks.shift());
      },
      cancel,
    });
    await expectRejection(request({ body, headers }), 413, "Request body too large");
    expect(cancel).toHaveBeenCalled();
    expect(mocks.verifyDashboardPassword).not.toHaveBeenCalled();
  });

  it("does not expose exception details from password reauthentication", async () => {
    mocks.verifyDashboardPassword.mockRejectedValueOnce(new Error(password));
    await expectRejection(request(), 500, "Failed to export database");
  });
});
