"use client";

import { useState } from "react";
import { Button, Input, Modal } from "@/shared/components";
import { startCodexSignIn, completeCodexSignIn, importCodexToken } from "./codexDashboard.js";

export default function CodexSignInModal({ onClose, onSuccess }) {
  const [authUrl, setAuthUrl] = useState("");
  const [callback, setCallback] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (action, done) => {
    setError("");
    setBusy(true);
    try { done(await action()); }
    catch (cause) { setError(cause.message || "Codex request failed."); }
    finally { setBusy(false); }
  };
  return (
    <Modal isOpen onClose={() => !busy && onClose()} title="Connect Codex">
      <div className="space-y-3">
        <p className="text-sm text-text-muted">Sign in with OpenAI, or import an existing Codex access token that you control.</p>
        {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
        <Button disabled={busy} onClick={() => { setCallback(""); void run(() => startCodexSignIn(), setAuthUrl); }}>Start OpenAI sign-in</Button>
        {authUrl && <>
          <a className="block text-primary" href={authUrl} target="_blank" rel="noopener noreferrer">Open OpenAI authorization</a>
          <p className="text-sm text-text-muted">After sign-in, copy the full localhost callback URL from that tab, even if the browser says it could not connect.</p>
          <Input label="Callback URL" value={callback} onChange={e => setCallback(e.target.value)} autoComplete="off" />
          <Button disabled={busy || !callback.trim()} onClick={() => void run(() => completeCodexSignIn(callback), onSuccess)}>Finish sign-in</Button>
        </>}
        <Input type="password" label="Existing access token" value={token} onChange={e => setToken(e.target.value)} autoComplete="off" />
        <Button variant="secondary" disabled={busy || !token.trim()} onClick={() => void run(() => importCodexToken(token), onSuccess)}>Import access token</Button>
      </div>
    </Modal>
  );
}
