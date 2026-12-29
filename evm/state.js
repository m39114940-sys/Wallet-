// EVM account state for the new Testnet: accounts, code, storage, and a deterministic
// Merkle Patricia Trie state root (Ethereum-shaped: keccak over address/slot keys,
// RLP account records [nonce, balance, storageRoot, codeHash]).
//
// Accounts are plain { nonce, balance, code, storage } records. This module is the
// canonical EVM state used by blocks; SNN ledger accounts live in js/ledger.js and
// are never merged into it. No value is created from nothing.
import { keccak_256 } from "@noble/hashes/sha3.js";
import { RLP } from "@ethereumjs/rlp";
import { EvmError } from "./errors.js";
import { isEvmAddress } from "./accounts.js";

export const EVM_STATE_DOMAIN = "snn-evm-state-v1";
export const EMPTY_TRIE_ROOT = "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421";
// Pre-B36 empty-set root (SHA-256 of the empty snapshot). Kept only for an empty account set so
// chains with no EVM accounts keep their existing state roots, block hashes, and certificates.
// As soon as any EVM account exists, root() is the Merkle Patricia Trie root of the account set.
export const LEGACY_EMPTY_EVM_ROOT = "0xa5c38c36e22792f128306cf42641a0c4252f5fe66624f4f4111a5505831642c8";
const AMOUNT_PATTERN = /^(0|[1-9][0-9]*)$/;
const HEX_BYTES = /^0x([0-9a-f]{2})*$/;
const HEX_32 = /^0x[0-9a-f]{64}$/;
const SNAPSHOT_FIELDS = ["domain", "accounts"];

function badSnapshot(message) {
  throw new EvmError("BAD_STATE_SNAPSHOT", message);
}

const hexOf = (bytes) => "0x" + Buffer.from(bytes).toString("hex");

function bytesOf(hex) {
  if (typeof hex !== "string" || !HEX_BYTES.test(hex)) throw new EvmError("BAD_BYTES", "bytes must be 0x-prefixed lowercase hex");
  return Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
}

function normalizeBytes(value) {
  if (value instanceof Uint8Array) return hexOf(value);
  if (typeof value === "string") {
    if (!HEX_BYTES.test(value)) throw new EvmError("BAD_BYTES", "bytes must be 0x-prefixed lowercase hex");
    return value;
  }
  throw new EvmError("BAD_BYTES", "bytes must be Uint8Array or hex string");
}

function normalizeSlot(slot) {
  if (slot instanceof Uint8Array) return "0x" + Buffer.from(slot).toString("hex").padStart(64, "0");
  if (typeof slot === "string") {
    const bare = slot.startsWith("0x") ? slot.slice(2) : slot;
    if (!/^[0-9a-f]{1,64}$/.test(bare)) throw new EvmError("BAD_STORAGE_KEY", "storage key must be up to 32 bytes of lowercase hex");
    return "0x" + bare.padStart(64, "0");
  }
  throw new EvmError("BAD_STORAGE_KEY", "storage key must be bytes or hex");
}

function normalizeValue(value) {
  if (value instanceof Uint8Array) return "0x" + Buffer.from(value).toString("hex").padStart(64, "0");
  if (typeof value === "string") {
    const bare = value.startsWith("0x") ? value.slice(2) : value;
    if (!/^[0-9a-f]{1,64}$/.test(bare)) throw new EvmError("BAD_STORAGE_VALUE", "storage value must be up to 32 bytes of lowercase hex");
    return "0x" + bare.padStart(64, "0");
  }
  throw new EvmError("BAD_STORAGE_VALUE", "storage value must be bytes or hex");
}

const isZeroHex = (hex) => /^0x0*$/.test(hex);

// Minimal big-endian bytes for an unsigned integer (zero is empty bytes, as in RLP).
function intToBytes(value) {
  if (value === 0n) return new Uint8Array(0);
  let hex = value.toString(16);
  if (hex.length % 2 !== 0) hex = "0" + hex;
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

function nibblesOf(bytes) {
  const out = [];
  for (const byte of bytes) {
    out.push(byte >> 4, byte & 0x0f);
  }
  return out;
}

// Ethereum hex-prefix encoding for trie paths.
function compactEncode(path, isLeaf) {
  const odd = path.length % 2 === 1;
  const flag = (isLeaf ? 2 : 0) + (odd ? 1 : 0);
  const out = [];
  if (odd) {
    out.push((flag << 4) | path[0]);
    for (let i = 1; i < path.length; i += 2) out.push((path[i] << 4) | path[i + 1]);
  } else {
    out.push(flag << 4);
    for (let i = 0; i < path.length; i += 2) out.push((path[i] << 4) | path[i + 1]);
  }
  return Uint8Array.from(out);
}

function commonPrefixLength(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

const keccakBytes = (bytes) => keccak_256(bytes);

// Builds a node as an RLP-ready nested array and returns the encoded form.
// Entries: [{ nibbles, value: Uint8Array }], sorted by nibbles, unique keys.
function buildTrieNode(entries) {
  if (entries.length === 1) {
    return [compactEncode(entries[0].nibbles, true), entries[0].value];
  }
  const first = entries[0].nibbles;
  let prefix = first.length;
  for (let i = 1; i < entries.length; i++) {
    prefix = Math.min(prefix, commonPrefixLength(first, entries[i].nibbles));
  }
  if (prefix > 0) {
    const shared = first.slice(0, prefix);
    const children = entries.map((e) => ({ nibbles: e.nibbles.slice(prefix), value: e.value }));
    return [compactEncode(shared, false), nodeRef(buildTrieNode(children))];
  }
  const branch = Array.from({ length: 17 }, () => new Uint8Array(0));
  const groups = new Map();
  for (const entry of entries) {
    if (entry.nibbles.length === 0) {
      branch[16] = entry.value;
      continue;
    }
    const nibble = entry.nibbles[0];
    if (!groups.has(nibble)) groups.set(nibble, []);
    groups.get(nibble).push({ nibbles: entry.nibbles.slice(1), value: entry.value });
  }
  for (const [nibble, group] of groups) {
    branch[nibble] = nodeRef(buildTrieNode(group));
  }
  return branch;
}

function nodeRef(node) {
  const encoded = RLP.encode(node);
  if (encoded.length < 32) return node;
  return keccakBytes(encoded);
}

function trieRoot(entries) {
  if (entries.length === 0) return EMPTY_TRIE_ROOT;
  const rootNode = buildTrieNode(entries);
  return hexOf(keccakBytes(RLP.encode(rootNode)));
}

// MPT root for raw byte keys (not hashed) and raw byte values, e.g. the Ethereum receipts trie.
// Reuses the same trie builder as the account/storage roots, so there is one implementation.
export function unhashedMptRoot(pairs) {
  const entries = pairs.map(({ key, value }) => ({ nibbles: nibblesOf(key), value }));
  entries.sort((a, b) => {
    for (let i = 0; i < Math.min(a.nibbles.length, b.nibbles.length); i++) {
      if (a.nibbles[i] !== b.nibbles[i]) return a.nibbles[i] - b.nibbles[i];
    }
    return a.nibbles.length - b.nibbles.length;
  });
  return trieRoot(entries);
}

export class EvmAccounts {
  #accounts = new Map(); // address -> { nonce: number, balance: bigint, code: string, storage: Map<slot, value> }

  // allocations: { "0x…": "decimal base units" }. Validated strictly; nothing is rounded.
  static fromAllocations(allocations = {}) {
    const state = new EvmAccounts();
    for (const [address, amount] of Object.entries(allocations)) {
      if (!isEvmAddress(address)) throw new EvmError("BAD_ADDRESS", `invalid allocation address ${address}`);
      if (typeof amount !== "string" || !AMOUNT_PATTERN.test(amount)) {
        throw new EvmError("BAD_AMOUNT", `allocation for ${address} must be a decimal string`);
      }
      state.#accounts.set(address, { nonce: 0, balance: BigInt(amount), code: "0x", storage: new Map() });
    }
    return state;
  }

  // Strict, deterministic local representation. It is data export, not proof that the state is canonical.
  // Entries are [address, nonce, balance, code, storage] with storage as sorted [slot, value] pairs.
  toJSON() {
    return {
      domain: EVM_STATE_DOMAIN,
      accounts: [...this.#accounts]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([address, account]) => [
          address,
          account.nonce,
          account.balance.toString(),
          account.code,
          [...account.storage.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        ]),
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
      if (!Array.isArray(entry) || (entry.length !== 3 && entry.length !== 5)) {
        badSnapshot("EVM account entry must contain address, nonce, balance, and optionally code and storage.");
      }
      const [address, nonce, balance, codeRaw = "0x", storageRaw = []] = entry;
      if (!isEvmAddress(address) || (previous !== "" && address <= previous)) {
        badSnapshot("EVM account addresses must be valid, unique, and strictly sorted.");
      }
      if (!Number.isSafeInteger(nonce) || nonce < 0) badSnapshot("EVM account nonce is invalid.");
      if (typeof balance !== "string" || !AMOUNT_PATTERN.test(balance)) badSnapshot("EVM account balance is invalid.");
      if (typeof codeRaw !== "string" || !HEX_BYTES.test(codeRaw)) badSnapshot("EVM account code is invalid.");
      if (!Array.isArray(storageRaw)) badSnapshot("EVM account storage is invalid.");
      const storage = new Map();
      let previousSlot = "";
      for (const pair of storageRaw) {
        if (!Array.isArray(pair) || pair.length !== 2) badSnapshot("EVM storage entry must contain slot and value.");
        const [slot, value] = pair;
        if (typeof slot !== "string" || !HEX_32.test(slot) || (previousSlot !== "" && slot <= previousSlot)) {
          badSnapshot("EVM storage slots must be 32-byte lowercase hex, unique and sorted.");
        }
        if (typeof value !== "string" || !HEX_32.test(value)) badSnapshot("EVM storage value is invalid.");
        storage.set(slot, value);
        previousSlot = slot;
      }
      state.#accounts.set(address, { nonce, balance: BigInt(balance), code: codeRaw, storage });
      previous = address;
    }
    return state;
  }

  get(address) {
    const account = this.#accounts.get(address);
    return account ? { nonce: account.nonce, balance: account.balance } : { nonce: 0, balance: 0n };
  }

  has(address) {
    return this.#accounts.has(address);
  }

  codeOf(address) {
    return this.#accounts.get(address)?.code ?? "0x";
  }

  getCode(address) {
    return bytesOf(this.codeOf(address));
  }

  setCode(address, code) {
    const normalized = normalizeBytes(code);
    const account = this.#ensure(address);
    account.code = normalized;
  }

  getStorage(address, key) {
    const account = this.#accounts.get(address);
    if (!account) return "0x" + "00".repeat(32);
    return account.storage.get(normalizeSlot(key)) ?? "0x" + "00".repeat(32);
  }

  setStorage(address, key, value) {
    const slot = normalizeSlot(key);
    const normalized = normalizeValue(value);
    const account = this.#ensure(address);
    if (isZeroHex(normalized)) account.storage.delete(slot);
    else account.storage.set(slot, normalized);
  }

  clearStorage(address) {
    const account = this.#accounts.get(address);
    if (account) account.storage = new Map();
  }

  deleteAccount(address) {
    this.#accounts.delete(address);
  }

  setNonce(address, nonce) {
    if (!Number.isSafeInteger(nonce) || nonce < 0) throw new EvmError("BAD_NONCE", "nonce must be a non-negative safe integer");
    this.#ensure(address).nonce = nonce;
  }

  setBalance(address, balance) {
    if (typeof balance !== "bigint" || balance < 0n) throw new EvmError("BAD_AMOUNT", "balance must be a non-negative BigInt");
    this.#ensure(address).balance = balance;
  }

  #ensure(address) {
    if (!isEvmAddress(address)) throw new EvmError("BAD_ADDRESS", "EVM address must be 0x followed by 40 lowercase hex characters");
    let account = this.#accounts.get(address);
    if (!account) {
      account = { nonce: 0, balance: 0n, code: "0x", storage: new Map() };
      this.#accounts.set(address, account);
    }
    return account;
  }

  clone() {
    const copy = new EvmAccounts();
    for (const [address, account] of this.#accounts) {
      copy.#accounts.set(address, {
        nonce: account.nonce,
        balance: account.balance,
        code: account.code,
        storage: new Map(account.storage),
      });
    }
    return copy;
  }

  // Replace this state's contents with another state's contents (used after a validated execution).
  replaceFrom(other) {
    if (!(other instanceof EvmAccounts)) throw new EvmError("BAD_STATE", "replaceFrom expects EvmAccounts");
    this.#accounts = new Map();
    for (const [address, account] of other.#accounts) {
      this.#accounts.set(address, {
        nonce: account.nonce,
        balance: account.balance,
        code: account.code,
        storage: new Map(account.storage),
      });
    }
  }

  credit(address, amount) {
    const account = this.#ensure(address);
    account.balance += amount;
  }

  debit(address, amount) {
    const account = this.#accounts.get(address) ?? { nonce: 0, balance: 0n, code: "0x", storage: new Map() };
    if (account.balance < amount) throw new EvmError("INSUFFICIENT_BALANCE", "balance is below the amount plus fee");
    account.balance -= amount;
    this.#accounts.set(address, account);
  }

  bumpNonce(address) {
    const account = this.#ensure(address);
    account.nonce += 1;
  }

  // Merkle Patricia state root: keccak MPT over keccak(address) -> RLP(account),
  // where account includes storageRoot (keccak MPT over keccak(slot) -> RLP(value))
  // and codeHash (keccak(code)). Empty account set root is the standard empty trie root.
  root() {
    if (this.#accounts.size === 0) return LEGACY_EMPTY_EVM_ROOT;
    const entries = [];
    for (const [address, account] of [...this.#accounts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const storageEntries = [...account.storage.entries()]
        .filter(([, value]) => !isZeroHex(value))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([slot, value]) => ({
          nibbles: nibblesOf(keccakBytes(Uint8Array.from(Buffer.from(slot.slice(2), "hex")))),
          value: RLP.encode(intToBytes(BigInt(value))),
        }));
      const storageRoot = bytesOf(trieRoot(storageEntries));
      const codeHash = keccakBytes(bytesOf(account.code));
      const accountRecord = RLP.encode([
        intToBytes(BigInt(account.nonce)),
        intToBytes(account.balance),
        storageRoot,
        codeHash,
      ]);
      entries.push({
        nibbles: nibblesOf(keccakBytes(Uint8Array.from(Buffer.from(address.slice(2), "hex")))),
        value: accountRecord,
      });
    }
    entries.sort((a, b) => {
      for (let i = 0; i < Math.min(a.nibbles.length, b.nibbles.length); i++) {
        if (a.nibbles[i] !== b.nibbles[i]) return a.nibbles[i] - b.nibbles[i];
      }
      return a.nibbles.length - b.nibbles.length;
    });
    return trieRoot(entries);
  }
}
