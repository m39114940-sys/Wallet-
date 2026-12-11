// EVM account state for the new Testnet, first slice: value transfers only.
// Accounts are plain {nonce, balance} records. The root is SHA-256 over the sorted account set.
// This is NOT a Merkle Patricia Trie root. It is deterministic and sufficient for transfers. When contract storage
// arrives, the root must move to a trie, and that change needs the owner's approval.
import { createHash } from "node:crypto";
import { EvmError } from "./errors.js";
import { isEvmAddress } from "./accounts.js";

export const EVM_STATE_DOMAIN = "snn-evm-state-v1";
const AMOUNT_PATTERN = /^(0|[1-9][0-9]*)$/;
const MAX_UINT256_DECIMAL_DIGITS = 78;
export const EVM_MAX_UINT256 = (1n << 256n) - 1n;

function parseBalance(value, errorCode, message) {
  if (typeof value !== "string" || value.length > MAX_UINT256_DECIMAL_DIGITS || !AMOUNT_PATTERN.test(value)) {
    throw new EvmError(errorCode, message);
  }
  const amount = BigInt(value);
  if (amount > EVM_MAX_UINT256) throw new EvmError(errorCode, message);
  return amount;
}

function assertAmount(amount) {
  if (typeof amount !== "bigint" || amount < 0n || amount > EVM_MAX_UINT256) {
    throw new EvmError("BAD_AMOUNT", "amount must be a uint256 non-negative BigInt");
  }
}
const SNAPSHOT_FIELDS = ["domain", "accounts"];

function badSnapshot(message) {
  throw new EvmError("BAD_STATE_SNAPSHOT", message);
}

export class EvmAccounts {
  #accounts = new Map(); // address -> { nonce: number, balance: bigint }

  // allocations: { "0x…": "decimal base units" }. Validated strictly; nothing is rounded.
  static fromAllocations(allocations = {}) {
    const state = new EvmAccounts();
    for (const [address, amount] of Object.entries(allocations)) {
      if (!isEvmAddress(address)) throw new EvmError("BAD_ADDRESS", `invalid allocation address ${address}`);
      const balance = parseBalance(amount, "BAD_AMOUNT", `allocation for ${address} must be a uint256 decimal string`);
      state.#accounts.set(address, { nonce: 0, balance });
    }
    return state;
  }

  // Strict, deterministic local representation. It is data export, not proof that the state is canonical.
  toJSON() {
    return {
      domain: EVM_STATE_DOMAIN,
      accounts: [...this.#accounts]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([address, account]) => [address, account.nonce, account.balance.toString()]),
    };
  }

  // Rebuilds an EVM account set from a strict local representation.
  // Chain-level trust must still be established by replay or an authenticated checkpoint.
  static fromSnapshot(snapshot) {
    if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot) ||
        Object.keys(snapshot).sort().join("|") !== [...SNAPSHOT_FIELDS].sort().join("|") ||
        snapshot.domain !== EVM_STATE_DOMAIN || !Array.isArray(snapshot.accounts)) {
      badSnapshot("EVM state snapshot has an unsupported shape or domain.");
    }
    const state = new EvmAccounts();
    let previous = "";
    for (const entry of snapshot.accounts) {
      if (!Array.isArray(entry) || entry.length !== 3) badSnapshot("EVM account entry must contain address, nonce, and balance.");
      const [address, nonce, balance] = entry;
      if (!isEvmAddress(address) || (previous !== "" && address <= previous)) {
        badSnapshot("EVM account addresses must be valid, unique, and strictly sorted.");
      }
      if (!Number.isSafeInteger(nonce) || nonce < 0) badSnapshot("EVM account nonce is invalid.");
      let parsedBalance;
      try { parsedBalance = parseBalance(balance, "BAD_STATE_SNAPSHOT", "EVM account balance is invalid."); }
      catch { badSnapshot("EVM account balance is invalid."); }
      state.#accounts.set(address, { nonce, balance: parsedBalance });
      previous = address;
    }
    return state;
  }

  get(address) {
    const account = this.#accounts.get(address);
    return account ? { nonce: account.nonce, balance: account.balance } : { nonce: 0, balance: 0n };
  }

  clone() {
    const copy = new EvmAccounts();
    for (const [address, account] of this.#accounts) copy.#accounts.set(address, { ...account });
    return copy;
  }

  credit(address, amount) {
    if (!isEvmAddress(address)) throw new EvmError("BAD_ADDRESS", "credit address must be a valid EVM address");
    assertAmount(amount);
    const account = this.#accounts.get(address) ?? { nonce: 0, balance: 0n };
    const balance = account.balance + amount;
    if (balance > EVM_MAX_UINT256) throw new EvmError("BALANCE_OVERFLOW", "resulting balance exceeds uint256");
    this.#accounts.set(address, { nonce: account.nonce, balance });
  }

  debit(address, amount) {
    if (!isEvmAddress(address)) throw new EvmError("BAD_ADDRESS", "debit address must be a valid EVM address");
    assertAmount(amount);
    const account = this.get(address);
    if (account.balance < amount) throw new EvmError("INSUFFICIENT_BALANCE", "balance is below the amount plus fee");
    this.#accounts.set(address, { nonce: account.nonce, balance: account.balance - amount });
  }

  bumpNonce(address) {
    if (!isEvmAddress(address)) throw new EvmError("BAD_ADDRESS", "nonce address must be a valid EVM address");
    const account = this.get(address);
    if (!Number.isSafeInteger(account.nonce) || account.nonce >= Number.MAX_SAFE_INTEGER) {
      throw new EvmError("NONCE_OVERFLOW", "account nonce cannot be incremented safely");
    }
    this.#accounts.set(address, { nonce: account.nonce + 1, balance: account.balance });
  }

  root() {
    const entries = [...this.#accounts]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([address, account]) => [address, account.nonce, account.balance.toString()]);
    const digest = createHash("sha256").update(JSON.stringify({ domain: EVM_STATE_DOMAIN, accounts: entries })).digest("hex");
    return `0x${digest}`;
  }
}
