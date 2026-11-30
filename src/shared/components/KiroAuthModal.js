"use client";

import { useEffect, useState } from "react";
import Modal from "./Modal";
import Button from "./Button";
import Input from "./Input";

/** Method selection for retained Kiro device/social/import/API-key flows. */
export default function KiroAuthModal({ isOpen, ...props }) {
  // Discard form secrets when the dialog closes instead of resetting in an effect.
  return isOpen ? <KiroAuthSession {...props} /> : null;
}

function KiroAuthSession({ onMethodSelect, onClose }) {
  const [method, setMethod] = useState("");
  const [region, setRegion] = useState("us-east-1");
  const [startUrl, setStartUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [refreshToken, setRefreshToken] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [cliProxyAuth, setCliProxyAuth] = useState("");
  const [cacheFound, setCacheFound] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (method !== "import") return;
    const controller = new AbortController();
    fetch("/api/oauth/kiro/auto-import", { signal: controller.signal, cache: "no-store" }).then((response) => response.json()).then((data) => { if (!controller.signal.aborted) setCacheFound(data.found === true); }).catch(() => {});
    return () => controller.abort();
  }, [method]);
  const submit = async (event, fromCache = false) => {
    event?.preventDefault(); setBusy(true); setError("");
    try {
      if (method === "idc") { onMethodSelect("idc", { startUrl: startUrl.trim(), region }); return; }
      const action = fromCache ? "auto-import" : method;
      let body = method === "api-key" ? { apiKey: apiKey.trim(), region } : method === "import-cli-proxy" ? { cliProxyAuth: JSON.parse(cliProxyAuth) } : { refreshToken: refreshToken.trim(), clientId: clientId.trim(), clientSecret: clientSecret.trim(), region };
      if (fromCache) body = {};
      const response = await fetch(`/api/oauth/kiro/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || "Unable to connect Kiro.");
      setApiKey(""); setRefreshToken(""); setClientSecret(""); setCliProxyAuth("");
      onMethodSelect(method, { connection: data.connection, completed: true });
    } catch (cause) { setError(cause instanceof SyntaxError ? "Enter valid CLIProxy JSON." : cause.message || "Unable to connect Kiro."); }
    finally { setBusy(false); }
  };
  return (
    <Modal isOpen={true} onClose={onClose} title="Connect Kiro">
      {!method ? <div className="space-y-3">
        <p className="text-sm text-text-muted">Choose the sign-in method for your Kiro account.</p>
        <div className="flex flex-col gap-2">
          <Button onClick={() => onMethodSelect("builder-id")}>AWS Builder ID</Button>
          <Button variant="secondary" onClick={() => setMethod("idc")}>IAM Identity Center</Button>
          <Button variant="secondary" onClick={() => onMethodSelect("social", { provider: "google" })}>Continue with Google</Button>
          <Button variant="secondary" onClick={() => onMethodSelect("social", { provider: "github" })}>Continue with GitHub</Button>
          <Button variant="secondary" onClick={() => setMethod("api-key")}>Kiro API key</Button>
          <Button variant="secondary" onClick={() => setMethod("import")}>Import refresh token / local Kiro cache</Button>
          <Button variant="secondary" onClick={() => setMethod("import-cli-proxy")}>Import CLIProxy Microsoft credentials</Button>
        </div>
      </div> : <form onSubmit={submit} className="space-y-4">
        {method === "idc" && <Input label="IAM Identity Center start URL" type="url" placeholder="https://example.awsapps.com/start" value={startUrl} onChange={(e) => setStartUrl(e.target.value)} required />}
        {method !== "import-cli-proxy" && <Input label="AWS region" value={region} onChange={(e) => setRegion(e.target.value)} required />}
        {method === "api-key" && <Input label="Kiro API key" type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} required />}
        {method === "import" && <>
          {cacheFound && <div className="space-y-2"><p className="text-sm text-text-muted">Kiro credentials were found on this server. Import them without copying secrets into your browser.</p><Button type="button" variant="secondary" loading={busy} onClick={(event) => submit(event, true)}>Import from server cache</Button></div>}
          <Input label="Refresh token" type="password" autoComplete="off" value={refreshToken} onChange={(e) => setRefreshToken(e.target.value)} required />
          <Input label="Device client ID (optional)" value={clientId} onChange={(e) => setClientId(e.target.value)} />
          <Input label="Device client secret (optional)" type="password" autoComplete="off" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} />
          <p className="text-xs text-text-muted">Supply both device client fields for an IAM Identity Center / Builder ID token; leave both empty for a social refresh token.</p>
        </>}
        {method === "import-cli-proxy" && <label className="block text-sm text-text-main">CLIProxy auth JSON<textarea className="mt-2 w-full rounded-lg bg-surface-2 p-3 font-mono text-sm" rows={7} autoComplete="off" value={cliProxyAuth} onChange={(e) => setCliProxyAuth(e.target.value)} required /></label>}
        {error && <p className="text-sm text-red-500" role="alert">{error}</p>}
        <div className="flex gap-2"><Button type="button" variant="ghost" onClick={() => { setMethod(""); setError(""); }}>Back</Button><Button type="submit" loading={busy}>{method === "idc" ? "Continue" : "Connect Kiro"}</Button></div>
      </form>}
    </Modal>
  );
}
