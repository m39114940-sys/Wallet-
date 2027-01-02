// Redaction helper for log and error boundaries. Secrets never reach logs.

export const REDACTED = "[REDACTED]";

function collectSecrets(secrets) {
  const out = [];
  if (secrets === undefined || secrets === null) return out;
  if (Array.isArray(secrets)) {
    for (const s of secrets) out.push(...collectSecrets(s));
    return out;
  }
  if (typeof secrets === "string") {
    if (secrets.length > 0) out.push(secrets);
    return out;
  }
  if (typeof secrets === "object") {
    for (const v of Object.values(secrets)) out.push(...collectSecrets(v));
  }
  return out;
}

export function redactSecrets(value, secrets = []) {
  let text;
  if (typeof value === "string") text = value;
  else {
    try { text = JSON.stringify(value); } catch { text = String(value); }
  }
  for (const secret of collectSecrets(secrets)) {
    if (secret.length === 0) continue;
    text = text.split(secret).join(REDACTED);
  }
  // Redact labelled secrets and long hex blobs.
  text = text.replace(/(passphrase|password|secret|privateKey|private_key|sessionId|session_id|token|apiKey|api_key)\s*[:=]\s*[^,\s)}\]]+/gi, `$1=${REDACTED}`);
  text = text.replace(/\b[0-9a-f]{32,}\b/gi, REDACTED);
  return text;
}

export const redact = redactSecrets;
export const redactLog = redactSecrets;
export const sanitize = redactSecrets;
export const sanitizeLog = redactSecrets;

export default redactSecrets;