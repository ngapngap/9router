"use client";

import { useEffect, useRef, useState } from "react";
import Modal from "./Modal";
import Button from "./Button";
import Input from "./Input";

const DEVICE_PROVIDERS = new Set(["glm", "workbuddy", "workbuddy-ai", "kiro", "kimi", "kimi-coding", "kilocode"]);
function safeVerificationUrl(value) {
  try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password ? url.toString() : null; } catch { return null; }
}

/** Retained device authorization and AutoClaw paste flow. Secrets stay server-side. */
export default function OAuthModal({ isOpen, provider, providerInfo, onSuccess, onClose, idcConfig }) {
  const startUrl = idcConfig?.startUrl || "";
  const region = idcConfig?.region || "us-east-1";
  // A closed or changed authorization context must not reuse tokens or a device session.
  return isOpen ? <OAuthSession key={JSON.stringify([provider, startUrl, region])} provider={provider} providerInfo={providerInfo} onSuccess={onSuccess} onClose={onClose} startUrl={startUrl} region={region} /> : null;
}

function OAuthSession({ provider, providerInfo, onSuccess, onClose, startUrl, region }) {
  const [device, setDevice] = useState(null);
  const [error, setError] = useState(() => provider === "autoclaw" || DEVICE_PROVIDERS.has(provider) ? "" : "OAuth is not supported for this provider.");
  const [busy, setBusy] = useState(() => DEVICE_PROVIDERS.has(provider));
  const [retry, setRetry] = useState(0);
  const [accessToken, setAccessToken] = useState("");
  const [refreshToken, setRefreshToken] = useState("");
  const onSuccessRef = useRef(onSuccess);
  useEffect(() => { onSuccessRef.current = onSuccess; }, [onSuccess]);

  useEffect(() => {
    if (!DEVICE_PROVIDERS.has(provider)) return;
    const controller = new AbortController();
    let timer;
    let cancelled = false;
    const poll = async (data, expiresAt) => {
      if (cancelled) return;
      if (Date.now() >= expiresAt) { setError("Sign-in expired. Please try again."); setBusy(false); return; }
      try {
        const response = await fetch(`/api/oauth/${encodeURIComponent(provider)}/poll`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: data.sessionId }), signal: controller.signal,
        });
        const result = await response.json();
        if (cancelled) return;
        if (!response.ok) throw new Error(result.error || "Unable to check sign-in.");
        if (result.success) { setBusy(false); onSuccessRef.current?.(result.connection); return; }
        if (!result.pending) throw new Error(result.errorDescription || "Authorization failed. Please try again.");
        timer = setTimeout(() => poll(data, expiresAt), Math.max(1, Number(data.interval) || 5) * 1000);
      } catch (cause) {
        if (!cancelled && cause.name !== "AbortError") { setError(cause.message || "Unable to complete sign-in."); setBusy(false); }
      }
    };
    const start = async () => {
      try {
        const query = new URLSearchParams();
        if (provider === "kiro") {
          query.set("region", region); query.set("auth_method", startUrl ? "idc" : "builder-id");
          if (startUrl) query.set("start_url", startUrl);
        }
        const response = await fetch(`/api/oauth/${encodeURIComponent(provider)}/device-code?${query}`, { signal: controller.signal, cache: "no-store" });
        const data = await response.json();
        if (cancelled) return;
        if (!response.ok || !data.sessionId) throw new Error(data.error || "Unable to start sign-in.");
        setDevice(data);
        const expiresAt = Date.now() + (Number(data.expires_in) > 0 ? Number(data.expires_in) : 600) * 1000;
        timer = setTimeout(() => poll(data, expiresAt), Math.max(1, Number(data.interval) || 5) * 1000);
      } catch (cause) {
        if (!cancelled && cause.name !== "AbortError") { setError(cause.message || "Unable to start sign-in."); setBusy(false); }
      }
    };
    start();
    return () => { cancelled = true; clearTimeout(timer); controller.abort(); };
  }, [provider, startUrl, region, retry]);

  const pasteToken = async (event) => {
    event.preventDefault(); setBusy(true); setError("");
    try {
      const response = await fetch("/api/oauth/autoclaw/exchange", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: accessToken.trim(), refreshToken: refreshToken.trim() }) });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error || "Unable to save AutoClaw credentials.");
      setAccessToken(""); setRefreshToken(""); onSuccessRef.current?.(result.connection);
    } catch (cause) { setError(cause.message || "Unable to save credentials."); }
    finally { setBusy(false); }
  };
  const verificationUrl = safeVerificationUrl(device?.verification_uri_complete || device?.verification_uri);
  return (
    <Modal isOpen={true} onClose={onClose} title={`Connect ${providerInfo?.name || provider}`}>
      <div className="space-y-4">
        {provider === "autoclaw" ? (
          <form onSubmit={pasteToken} className="space-y-4">
            <p className="text-sm text-text-muted">Paste your unexpired access token from the official AutoClaw client. A refresh token is optional.</p>
            <Input label="Access token" type="password" autoComplete="off" value={accessToken} onChange={(e) => setAccessToken(e.target.value)} required />
            <Input label="Refresh token (optional)" type="password" autoComplete="off" value={refreshToken} onChange={(e) => setRefreshToken(e.target.value)} />
            <Button type="submit" loading={busy} disabled={!accessToken.trim()}>Connect AutoClaw</Button>
          </form>
        ) : device ? (
          <>
            <p className="text-sm text-text-muted">Open the official authorization page and approve this device. Keep this dialog open until sign-in completes.</p>
            {device.user_code && <Input label="Device code" value={device.user_code} readOnly />}
            {verificationUrl && <a className="text-sm text-brand-500 underline" href={verificationUrl} target="_blank" rel="noopener noreferrer">Open authorization page</a>}
            {busy && <p className="text-sm text-text-muted" role="status">Waiting for authorization…</p>}
          </>
        ) : busy ? <p className="text-sm text-text-muted" role="status">Starting secure sign-in…</p> : null}
        {error && <p className="text-sm text-red-500" role="alert">{error}</p>}
        {error && provider !== "autoclaw" && DEVICE_PROVIDERS.has(provider) && <Button onClick={() => { setDevice(null); setError(""); setBusy(true); setRetry((value) => value + 1); }}>Try again</Button>}
      </div>
    </Modal>
  );
}
