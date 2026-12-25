// One bounded startup line that shows which durable stores verified and which
// refused. It contains only store names, sequence numbers and stable reason
// codes: no paths, keys, tokens, record data or unbounded messages.
const MAX_ENTRIES = 32;
const MAX_REPORT_CHARS = 2048;
const SAFE_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_CODE = /^[A-Z0-9_]{1,96}$/;

function safeName(value) {
  return typeof value === "string" && SAFE_NAME.test(value) ? value : "unknown-store";
}

function safeCode(value) {
  return typeof value === "string" && SAFE_CODE.test(value) ? value : "UNKNOWN_CODE";
}

function safeSequence(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function verifiedStorageEntry(name, sequence) {
  return Object.freeze({ name: safeName(name), status: "verified", sequence: safeSequence(sequence) });
}

export function refusedStorageEntry(name, error) {
  return Object.freeze({
    name: safeName(name),
    status: "refused",
    reasonCode: safeCode(error?.code ?? error?.message),
  });
}

export function formatStorageVerificationReport(entries) {
  if (!Array.isArray(entries)) return "storage-integrity: verified=0 refused=0";
  const bounded = entries.slice(0, MAX_ENTRIES);
  let verified = 0;
  let refused = 0;
  const parts = [];
  for (const entry of bounded) {
    if (entry?.status === "verified") {
      verified += 1;
      parts.push(`verified ${safeName(entry.name)} seq=${safeSequence(entry.sequence)}`);
    } else {
      refused += 1;
      parts.push(`refused ${safeName(entry?.name)} code=${safeCode(entry?.reasonCode)}`);
    }
  }
  if (entries.length > MAX_ENTRIES) parts.push(`omitted ${entries.length - MAX_ENTRIES}`);
  let line = `storage-integrity: verified=${verified} refused=${refused}`;
  if (parts.length > 0) line += " [" + parts.join("; ") + "]";
  if (line.length > MAX_REPORT_CHARS) {
    line = line.slice(0, MAX_REPORT_CHARS - 16) + "...(truncated)";
  }
  return line;
}

// Run a store startup step while collecting either its verified summary or its
// refusal code. The original error is always rethrown so startup still stops.
export function recordStorageStartup(entries, name, operation) {
  try {
    const result = operation();
    if (result && result.status === "verified" && Number.isSafeInteger(result.sequence)) {
      entries.push(result);
    } else if (result !== null && result !== undefined) {
      entries.push(verifiedStorageEntry(name, result.sequence ?? result.size ?? 0));
    }
    return result;
  } catch (error) {
    entries.push(refusedStorageEntry(name, error));
    throw error;
  }
}
