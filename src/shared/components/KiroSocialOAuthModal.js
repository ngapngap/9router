"use client";

import { useEffect, useState } from "react";
import Modal from "./Modal";
import Button from "./Button";
import Input from "./Input";

export default function KiroSocialOAuthModal({ isOpen, provider, ...props }) {
  // A provider change gets a fresh state/PKCE session and empty callback input.
  return isOpen ? <KiroSocialSession key={provider} provider={provider} {...props} /> : null;
}

function KiroSocialSession({ provider, onSuccess, onClose }) {
  const [auth, setAuth] = useState(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/oauth/kiro/social-authorize?provider=${encodeURIComponent(provider)}`, { signal: controller.signal, cache: "no-store" }).then(async (response) => {
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Unable to start Kiro sign-in.");
      if (!controller.signal.aborted) setAuth(data);
    }).catch((cause) => { if (!controller.signal.aborted) setError(cause.message || "Unable to start Kiro sign-in."); });
    return () => controller.abort();
  }, [provider]);
  const submit = async (event) => {
    event.preventDefault(); setError(""); setBusy(true);
    try {
      let url;
      try { url = new URL(callbackUrl.trim()); } catch { throw new Error("Paste the complete Kiro callback URL, including code and state."); }
      if (url.protocol !== "kiro:" || url.hostname.toLowerCase() !== "kiro.kiroagent" || url.pathname !== "/authenticate-success") throw new Error("Expected the official kiro://kiro.kiroAgent/authenticate-success callback URL.");
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      if (!code || !state || state !== auth?.state) throw new Error("Sign-in state does not match. Restart sign-in and use the callback from this session.");
      const response = await fetch("/api/oauth/kiro/social-exchange", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider, code, state, codeVerifier: auth.codeVerifier }) });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || "Unable to complete Kiro sign-in.");
      setCallbackUrl(""); setAuth(null); onSuccess?.(data.connection);
    } catch (cause) { setError(cause.message || "Unable to complete Kiro sign-in."); }
    finally { setBusy(false); }
  };
  return <Modal isOpen={true} onClose={onClose} title={`Kiro — ${provider === "google" ? "Google" : "GitHub"}`}>
    <form onSubmit={submit} className="space-y-4">
      <p className="text-sm text-text-muted">Sign in on the official Kiro authorization page. When prompted to open Kiro, copy the complete kiro:// callback link and paste it below.</p>
      {auth && <a className="text-brand-500 underline text-sm" href={auth.authUrl} target="_blank" rel="noopener noreferrer">Open Kiro sign-in</a>}
      {!auth && !error && <p className="text-sm text-text-muted">Preparing secure sign-in…</p>}
      <Input label="Kiro callback URL" type="password" autoComplete="off" value={callbackUrl} onChange={(e) => setCallbackUrl(e.target.value)} placeholder="kiro://kiro.kiroAgent/authenticate-success?code=…&state=…" required />
      {error && <p className="text-sm text-red-500" role="alert">{error}</p>}
      <Button type="submit" loading={busy} disabled={!auth || !callbackUrl.trim()}>Complete sign-in</Button>
    </form>
  </Modal>;
}
