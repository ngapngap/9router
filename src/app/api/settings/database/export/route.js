import { NextResponse } from "next/server";
import { verifyDashboardAuthToken, verifyDashboardPassword } from "@/lib/auth/dashboardSession";
import { exportDb } from "@/lib/localDb";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 4096;
const AUTHORITY = /^(?:\[[\da-f:.]+\]|[a-z\d._-]+)(?::\d{1,5})?$/i;

function json(body, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function isSameOriginBrowserRequest(request) {
  // Browser Fetch Metadata checks scheme as well as authority. Host is preserved
  // over the Go hop; the Next request URL can instead name the internal listener.
  // Do not use forwarding or peer headers for the CSRF check or authentication.
  if (request.headers.get("sec-fetch-site") !== "same-origin") return false;
  const rawOrigin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (!rawOrigin || !host || !AUTHORITY.test(host)) return false;
  try {
    const origin = new URL(rawOrigin);
    return (origin.protocol === "https:" || origin.protocol === "http:")
      && rawOrigin === origin.origin
      && origin.origin === new URL(`${origin.protocol}//${host}`).origin;
  } catch {
    return false;
  }
}

async function readPasswordBody(request) {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") return { status: 415, error: "Expected a JSON request body" };

  const length = request.headers.get("content-length");
  if (length !== null) {
    if (!/^\d+$/.test(length)) return { status: 400, error: "Invalid request body" };
    if (Number(length) > MAX_BODY_BYTES) return { status: 413, error: "Request body too large" };
  }
  if (!request.body) return { status: 400, error: "Invalid request body" };

  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        return { status: 413, error: "Request body too large" };
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
    if (body && typeof body === "object" && !Array.isArray(body)
      && Object.keys(body).length === 1 && typeof body.password === "string" && body.password) {
      return { password: body.password };
    }
  } catch {
    // Parsing exceptions may contain body excerpts; never log or return them.
  } finally {
    reader.releaseLock();
  }
  return { status: 400, error: "Invalid request body" };
}

async function hasDashboardSession(request) {
  return verifyDashboardAuthToken(request.cookies.get("auth_token")?.value);
}

// Both handlers also inherit the always-protected DB prefix in dashboardGuard.
// A valid CLI token accepted by the guard is not a dashboard session.
export async function GET(request) {
  try {
    if (!(await hasDashboardSession(request))) return json({ error: "Unauthorized" }, 401);
    // Set only by the executable wrapper's selected startup branch, not by app
    // settings or any client-supplied value. Unknown runtimes get no capability.
    const usePost = globalThis[Symbol.for("9router.databaseExportTransport")];
    if (typeof usePost === "boolean") return json({ usePost });
  } catch {
    // A missing or failed capability must not select the legacy export path.
  }
  return json({ error: "Database export mode unavailable" }, 503);
}

export async function POST(request) {
  if (!isSameOriginBrowserRequest(request)) return json({ error: "Invalid request origin" }, 403);
  try {
    if (!(await hasDashboardSession(request))) {
      return json({ error: "Unauthorized" }, 401);
    }
    const { password, status, error } = await readPasswordBody(request);
    if (status) return json({ error }, status);
    if (!(await verifyDashboardPassword(password))) return json({ error: "Invalid password" }, 401);
    return json(await exportDb());
  } catch {
    return json({ error: "Failed to export database" }, 500);
  }
}
