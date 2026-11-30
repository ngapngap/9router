// Strip credentials (and any provider-specific secrets) before a connection
// leaves the API layer. Older integrations may have saved temporary credentials
// in providerSpecificData even after their provider has been retired.
const PROVIDER_DATA_SECRET_FIELDS = new Set([
  "apikey",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "clientsecret",
  "secretaccesskey",
  "sessiontoken",
  "polltoken",
  "devicecode",
  "authorizationcode",
  "codeverifier",
  "privatekey",
  "password",
  "authcookie",
  "cookie",
  "cookies",
  "setcookie",
  "authorization",
  "proxyauthorization",
  "secretkey",
  "sessionkey",
  "jwt",
  "authjwt",
  "businessjwt",
  "sessionjwt",
]);

function isProviderDataSecretField(key) {
  const normalizedKey = key.toLowerCase().replace(/[^a-z]/g, "");
  return PROVIDER_DATA_SECRET_FIELDS.has(normalizedKey) || normalizedKey.endsWith("token");
}

function redactProxyUrl(value) {
  if (typeof value !== "string") return value == null ? value : "";
  if (!value) return value;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return value;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    // An invalid proxy URL is not useful display metadata and may contain secrets.
    return "";
  }
}

function stripProviderSpecificSecrets(value) {
  if (Array.isArray(value)) return value.map(stripProviderSpecificSecrets);
  if (!value || typeof value !== "object") return value;

  // Defining entries (rather than assigning keys) also handles legacy metadata
  // with an own "__proto__" key without changing the result's prototype.
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !isProviderDataSecretField(key))
      .map(([key, nested]) => [
        key,
        key.toLowerCase().replace(/[^a-z]/g, "") === "connectionproxyurl" && typeof nested === "string"
          ? redactProxyUrl(nested)
          : stripProviderSpecificSecrets(nested),
      ]),
  );
}

export function toProviderConnectionResponse(connection) {
  const { apiKey, accessToken, refreshToken, idToken, ...safe } = connection;
  if (safe.providerSpecificData) {
    safe.providerSpecificData = stripProviderSpecificSecrets(safe.providerSpecificData);
  }
  return safe;
}
