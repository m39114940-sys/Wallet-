// Versioned complete state commitment primitives. These functions are opt-in and do not alter V1.
import { sha256Hex, canonicalJson } from "./crypto.js";
import { isValidAddress } from "../js/ledger.js";

export const LEDGER_ROOT_V2_DOMAIN = "snn-ledger-v2";
export const VALIDATOR_ROOT_V2_DOMAIN = "snn-validators-v2";
export const STATE_ROOT_V2_DOMAIN = "snn-state-v2";

const HEX_64 = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const EVM_ROOT = /^0x[0-9a-f]{64}$/;

function hashCanonical(value) {
  return sha256Hex(canonicalJson(value));
}

export function ledgerRootV2(ledger) {
  if (ledger === null || typeof ledger?.toJSON !== "function") {
    throw Object.assign(new Error("V2 ledger root requires a Ledger instance"), { code: "BAD_V2_LEDGER" });
  }
  const snapshot = ledger.toJSON();
  const balances = Object.entries(snapshot.balances)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([address, units]) => {
      if (!isValidAddress(address) || typeof units !== "string" || !DECIMAL.test(units)) {
        throw Object.assign(new Error("V2 ledger contains a non-canonical balance"), { code: "BAD_V2_LEDGER" });
      }
      return [address, units];
    });
  const nonces = Object.entries(snapshot.nonces)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([address, nonce]) => {
      if (!isValidAddress(address) || !Number.isSafeInteger(nonce) || nonce < 0) {
        throw Object.assign(new Error("V2 ledger contains a non-canonical nonce"), { code: "BAD_V2_LEDGER" });
      }
      return [address, nonce];
    });
  const withdrawals = [...new Set(snapshot.transactions
    .filter((tx) => tx.type === "protocol" && tx.withdrawalId !== undefined)
    .map((tx) => tx.withdrawalId))]
    .sort((a, b) => a - b)
    .map((id) => {
      if (!Number.isSafeInteger(id) || id <= 0) {
        throw Object.assign(new Error("V2 ledger contains an invalid withdrawal id"), { code: "BAD_V2_LEDGER" });
      }
      return String(id);
    });
  const faucetRecipients = [...new Set(snapshot.transactions
    .filter((tx) => tx.type === "faucet")
    .map((tx) => tx.to))]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (faucetRecipients.some((address) => !isValidAddress(address))) {
    throw Object.assign(new Error("V2 ledger contains an invalid faucet replay marker"), { code: "BAD_V2_LEDGER" });
  }
  return hashCanonical({ domain: LEDGER_ROOT_V2_DOMAIN, balances, nonces, withdrawals, faucetRecipients });
}

export function validatorRootV2(stakes, jailed) {
  if (!(stakes instanceof Map) || !(jailed instanceof Set)) {
    throw Object.assign(new Error("V2 validator root requires Map stakes and Set jailed"), { code: "BAD_V2_VALIDATORS" });
  }
  for (const key of jailed) {
    if (!stakes.has(key)) {
      throw Object.assign(new Error("V2 jailed validator is absent from the validator set"), { code: "BAD_V2_VALIDATORS" });
    }
  }
  const validators = [...stakes]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([publicKey, stake]) => {
      if (typeof publicKey !== "string" || !HEX_64.test(publicKey) || typeof stake !== "bigint" || stake < 0n) {
        throw Object.assign(new Error("V2 validator entry is not canonical"), { code: "BAD_V2_VALIDATORS" });
      }
      return [publicKey, stake.toString(), jailed.has(publicKey)];
    });
  return hashCanonical({ domain: VALIDATOR_ROOT_V2_DOMAIN, validators });
}

export function compositeStateRootV2(ledger, stakes, jailed, evmRoot) {
  if (typeof evmRoot !== "string" || !EVM_ROOT.test(evmRoot)) {
    throw Object.assign(new Error("V2 EVM root must be 0x followed by 64 lowercase hex characters"), { code: "BAD_V2_EVM_ROOT" });
  }
  return hashCanonical({
    domain: STATE_ROOT_V2_DOMAIN,
    ledger: ledgerRootV2(ledger),
    validators: validatorRootV2(stakes, jailed),
    evm: evmRoot,
  });
}
