import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
const SECRET_VALUES = [
  "FwoGZX-saved-session-token",
  "legacy-refresh-token",
  "legacy-client-secret",
  "legacy-device-code",
  "legacy-api-key",
  "legacy-auth-cookie",
  "legacy-authorization",
  "legacy-secret-key",
  "legacy-session-key",
  "legacy-auth-jwt",
  "legacy-session-jwt",
  "proxy-secret-user",
  "proxy-secret-password",
];

let tempDir;
let listConnections;
let getConnection;
let updateConnection;
let createStoredConnection;
let getStoredConnection;

function request(method, url, body) {
  return new Request(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function seedLegacyConnection() {
  return createStoredConnection({
    provider: "bedrock",
    authType: "oauth",
    name: "Legacy connection",
    accessToken: "legacy-top-level-access-token",
    refreshToken: "legacy-top-level-refresh-token",
    idToken: "legacy-top-level-id-token",
    apiKey: "legacy-top-level-api-key",
    providerSpecificData: {
      accessKeyId: "ASIAEXAMPLE",
      sessionToken: SECRET_VALUES[0],
      region: "us-east-1",
      "refresh_token": SECRET_VALUES[1],
      client_secret: SECRET_VALUES[2],
      nested: {
        DEVICE_CODE: SECRET_VALUES[3],
        apiKey: SECRET_VALUES[4],
        auth_cookie: SECRET_VALUES[5],
        AUTHORIZATION: SECRET_VALUES[6],
        secretKey: SECRET_VALUES[7],
        session_key: SECRET_VALUES[8],
        authJwt: SECRET_VALUES[9],
        sessionJwt: SECRET_VALUES[10],
        region: "us-east-1",
      },
      connectionProxyUrl: `http://${SECRET_VALUES[11]}:${SECRET_VALUES[12]}@proxy.example:8080/`,
      proxyPoolId: "privoxy-1",
      connectionProxyEnabled: true,
      connectionNoProxy: "localhost,127.0.0.1",
      enabledModels: ["legacy-model"],
      labels: [{ name: "preserved" }],
    },
  });
}

describe("provider connection API secret redaction", () => {
  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-provider-api-secrets-"));
    process.env.DATA_DIR = tempDir;
    delete global._dbAdapter;
    vi.resetModules();
    vi.doMock("next/server", () => ({
      NextResponse: {
        json(body, init = {}) {
          return new Response(JSON.stringify(body), {
            status: init.status || 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      },
    }));

    ({ GET: listConnections } = await import("@/app/api/providers/route.js"));
    ({ GET: getConnection, PUT: updateConnection } = await import("@/app/api/providers/[id]/route.js"));
    ({ createProviderConnection: createStoredConnection, getProviderConnectionById: getStoredConnection } = await import("@/models/index.js"));
  });

  afterEach(() => {
    vi.doUnmock("next/server");
    vi.resetModules();
    global._dbAdapter?.instance?.close?.();
    delete global._dbAdapter;
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  it("recursively redacts secrets inside malformed legacy proxy URL metadata", async () => {
    const stored = await createStoredConnection({
      provider: "bedrock",
      authType: "oauth",
      name: "Malformed legacy proxy metadata",
      providerSpecificData: {
        region: "us-east-1",
        connectionProxyUrl: { accessToken: "malformed-object-access-token", nested: { sessionJwt: "malformed-object-jwt" } },
        connection_proxy_url: [{ refreshToken: "malformed-array-refresh-token" }],
      },
    });

    const response = await getConnection(
      new Request(`https://9router.local/api/providers/${stored.id}`),
      { params: Promise.resolve({ id: stored.id }) },
    );
    const body = await response.json();
    const serialized = JSON.stringify(body);

    expect(response.status).toBe(200);
    expect(serialized).not.toContain("malformed-object-access-token");
    expect(serialized).not.toContain("malformed-object-jwt");
    expect(serialized).not.toContain("malformed-array-refresh-token");
    expect(body.connection.providerSpecificData.connectionProxyUrl).toEqual({ nested: {} });
    expect(body.connection.providerSpecificData.connection_proxy_url).toEqual([{}]);
    expect(body.connection.providerSpecificData.region).toBe("us-east-1");
  });

  it("redacts nested secrets from list, detail, and update while preserving safe provider metadata", async () => {
    const stored = await seedLegacyConnection();
    expect(stored.providerSpecificData.sessionToken).toBe(SECRET_VALUES[0]);

    const listed = await listConnections();
    const detail = await getConnection(
      new Request(`https://9router.local/api/providers/${stored.id}`),
      { params: Promise.resolve({ id: stored.id }) },
    );
    const updated = await updateConnection(
      request("PUT", `https://9router.local/api/providers/${stored.id}`, { name: "Renamed legacy connection" }),
      { params: Promise.resolve({ id: stored.id }) },
    );

    expect(listed.status).toBe(200);
    expect(detail.status).toBe(200);
    expect(updated.status).toBe(200);
    const bodies = [await listed.json(), await detail.json(), await updated.json()];
    const serialized = JSON.stringify(bodies);
    for (const secret of [...SECRET_VALUES, "legacy-top-level-access-token", "legacy-top-level-refresh-token", "legacy-top-level-id-token", "legacy-top-level-api-key"]) {
      expect(serialized).not.toContain(secret);
    }

    const detailConnection = bodies[1].connection;
    expect(detailConnection.providerSpecificData).toMatchObject({
      accessKeyId: "ASIAEXAMPLE",
      region: "us-east-1",
      proxyPoolId: "privoxy-1",
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://proxy.example:8080/",
      connectionNoProxy: "localhost,127.0.0.1",
      enabledModels: ["legacy-model"],
      labels: [{ name: "preserved" }],
    });
    expect(detailConnection.providerSpecificData.nested).toEqual({ region: "us-east-1" });

    const persisted = await getStoredConnection(stored.id);
    expect(persisted.providerSpecificData.sessionToken).toBe(SECRET_VALUES[0]);
    expect(persisted.providerSpecificData.connectionProxyUrl).toBe(`http://${SECRET_VALUES[11]}:${SECRET_VALUES[12]}@proxy.example:8080/`);
    expect(persisted.refreshToken).toBe("legacy-top-level-refresh-token");
    expect(persisted.providerSpecificData.proxyPoolId).toBe("privoxy-1");
  });
});
