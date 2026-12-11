import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const wasmPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "vendor",
  "cometbft-light-client",
  "tendermint_light_client_js.js",
);

let wasmVerifier;

function loadWasmVerifier() {
  if (wasmVerifier) return wasmVerifier;
  try {
    wasmVerifier = require(wasmPath);
  } catch (error) {
    const wrapped = new Error(
      "CometBFT light-client WASM is not built. Run npm run build:cometbft-light-client before verifying witness proofs.",
      { cause: error },
    );
    throw wrapped;
  }
  if (typeof wasmVerifier.verify !== "function") {
    throw new Error("CometBFT light-client WASM does not expose verify()");
  }
  return wasmVerifier;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateLightBlock(block, label) {
  if (
    !isRecord(block) ||
    !isRecord(block.signed_header) ||
    !isRecord(block.signed_header.header) ||
    !isRecord(block.signed_header.commit) ||
    !isRecord(block.validator_set) ||
    !isRecord(block.next_validator_set) ||
    typeof block.provider !== "string" ||
    block.provider.length === 0
  ) {
    throw new TypeError(`${label} is not a complete CometBFT LightBlock`);
  }
}

function validateOptions(options) {
  if (!isRecord(options)) {
    throw new TypeError("light-client options are required");
  }
  const allowed = new Set(["trust_threshold", "trusting_period", "clock_drift"]);
  if (Object.keys(options).some((key) => !allowed.has(key))) {
    throw new TypeError("light-client options contain an unknown field");
  }
  const threshold = options.trust_threshold;
  if (
    !Array.isArray(threshold) ||
    threshold.length !== 2 ||
    !Number.isSafeInteger(threshold[0]) ||
    !Number.isSafeInteger(threshold[1]) ||
    threshold[0] < 1 ||
    threshold[1] < 2 ||
    threshold[0] >= threshold[1]
  ) {
    throw new TypeError("trust_threshold must be a positive fraction such as [1, 3]");
  }
  if (!Number.isSafeInteger(options.trusting_period) || options.trusting_period <= 0) {
    throw new TypeError("trusting_period must be a positive integer number of seconds");
  }
  if (!Number.isSafeInteger(options.clock_drift) || options.clock_drift < 0) {
    throw new TypeError("clock_drift must be a non-negative integer number of seconds");
  }
}

function hasVariant(value, name) {
  if (value instanceof Map) return value.has(name);
  return isRecord(value) && Object.hasOwn(value, name);
}

function getVariant(value, name) {
  return value instanceof Map ? value.get(name) : value?.[name];
}

function normalizeVerdict(raw) {
  // The upstream WASM API returns Result<Result<(), Verdict>, Error>.
  // serde-wasm-bindgen may represent enum variants as Maps rather than
  // ordinary objects, so support both representations explicitly.
  if (!isRecord(raw)) {
    return {
      ok: false,
      error: { type: "unexpected-verifier-response", rawType: typeof raw, rawValue: raw ?? null },
    };
  }
  if (hasVariant(raw, "Err")) {
    return { ok: false, error: getVariant(raw, "Err") };
  }
  if (!hasVariant(raw, "Ok")) {
    return {
      ok: false,
      error: {
        type: "unexpected-verifier-response",
        rawKeys: raw instanceof Map ? [...raw.keys()] : Object.keys(raw),
        rawValue: raw,
      },
    };
  }
  const inner = getVariant(raw, "Ok");
  if (hasVariant(inner, "Err")) {
    return { ok: false, error: getVariant(inner, "Err") };
  }
  if (hasVariant(inner, "Ok")) {
    return { ok: true, value: getVariant(inner, "Ok") };
  }
  // serde-wasm-bindgen serializes the upstream verifier's successful
  // Result<(), Verdict> as the unit-variant string "Success". Do not
  // generalize this to arbitrary strings: unknown response shapes fail closed.
  if (inner === "Success") {
    return { ok: true, value: null };
  }
  return {
    ok: false,
    error: {
      type: "unexpected-verifier-response",
      outerOkType: typeof inner,
      outerOkKeys: inner instanceof Map ? [...inner.keys()] : isRecord(inner) ? Object.keys(inner) : null,
      outerOkValue: inner ?? null,
    },
  };
}

function isValidRFC3339Timestamp(value) {
  const match = /^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2}):(\\d{2})(?:\\.\\d{1,9})?(Z|[+-](\\d{2}):(\\d{2}))$/.exec(value);
  if (!match) return false;

  const [, yearText, monthText, dayText, hourText, minuteText, secondText, zone, offsetHourText, offsetMinuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  if (
    year === 0 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth[month - 1] ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false;
  }
  if (zone !== "Z" && (Number(offsetHourText) > 23 || Number(offsetMinuteText) > 59)) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

/**
 * Verify an untrusted CometBFT LightBlock against an out-of-band trusted
 * LightBlock using the upstream tendermint-light-client-js 0.40.1 verifier.
 *
 * No trust threshold, trusting period, clock drift, or current time is
 * selected here: callers must supply the policy explicitly. A missing WASM
 * build or any verification error fails closed.
 */
export function verifyCometBFTLightBlockUpdate({ untrusted, trusted, options, now }) {
  validateLightBlock(untrusted, "untrusted");
  validateLightBlock(trusted, "trusted");
  validateOptions(options);
  if (typeof now !== "string" || !isValidRFC3339Timestamp(now))
    throw new TypeError("now must be an RFC3339 timestamp with an explicit timezone");
  }

  try {
    const raw = loadWasmVerifier().verify(untrusted, trusted, options, now);
    return normalizeVerdict(raw);
  } catch (error) {
    return {
      ok: false,
      error: {
        type: "light-client-verification-error",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
