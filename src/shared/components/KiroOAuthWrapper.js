"use client";

import { useState } from "react";
import OAuthModal from "./OAuthModal";
import KiroAuthModal from "./KiroAuthModal";
import KiroSocialOAuthModal from "./KiroSocialOAuthModal";

export default function KiroOAuthWrapper({ isOpen, ...props }) {
  // Closing unmounts the flow so the next opening starts at method selection.
  return isOpen ? <KiroOAuthFlow {...props} /> : null;
}

function KiroOAuthFlow({ providerInfo, onSuccess, onClose }) {
  const [selection, setSelection] = useState(null);
  const complete = (connection) => { setSelection(null); onSuccess?.(connection); onClose?.(); };
  const choose = (method, config) => {
    if (config?.completed) { complete(config.connection); return; }
    setSelection({ method, config });
  };
  const back = () => setSelection(null);
  if (!selection) return <KiroAuthModal isOpen={true} onMethodSelect={choose} onClose={onClose} />;
  if (selection.method === "social") return <KiroSocialOAuthModal isOpen={true} provider={selection.config.provider} onSuccess={complete} onClose={back} />;
  return <OAuthModal isOpen={true} provider="kiro" providerInfo={providerInfo} idcConfig={selection.method === "idc" ? selection.config : null} onSuccess={complete} onClose={back} />;
}
