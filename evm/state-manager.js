// StateManager adapter over EvmAccounts for @ethereumjs/evm. It exposes the Ethereum
// state interface (accounts, code, storage, checkpoints) without changing the chain's
// canonical EVM state format. Reverts restore a full snapshot, so failed calls leave no trace.
import { Account } from "@ethereumjs/util";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { EMPTY_TRIE_ROOT } from "./state.js";

const EMPTY_ROOT_BYTES = Uint8Array.from(Buffer.from(EMPTY_TRIE_ROOT.slice(2), "hex"));

function addressHex(address) {
  if (typeof address === "string") return address.toLowerCase();
  const bytes = address?.bytes ?? address;
  return "0x" + Buffer.from(bytes).toString("hex").toLowerCase();
}

const keyHex = (key) => "0x" + Buffer.from(key).toString("hex").padStart(64, "0");
const valueHex = (value) => "0x" + Buffer.from(value).toString("hex").padStart(64, "0");
const bytesOfHex = (hex) => Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
const codeHashOf = (codeHex) => keccak_256(bytesOfHex(codeHex));

function createOriginalStorageCache(manager) {
  const map = new Map();
  return {
    async get(address, key) {
      const addr = addressHex(address);
      const k = keyHex(key);
      const cached = map.get(addr)?.get(k);
      if (cached !== undefined) return cached;
      const value = await manager.getStorage(address, key);
      let forAddress = map.get(addr);
      if (!forAddress) {
        forAddress = new Map();
        map.set(addr, forAddress);
      }
      forAddress.set(k, value);
      return value;
    },
    put(address, key, value) {
      const addr = addressHex(address);
      const k = keyHex(key);
      let forAddress = map.get(addr);
      if (!forAddress) {
        forAddress = new Map();
        map.set(addr, forAddress);
      }
      if (!forAddress.has(k)) forAddress.set(k, value);
    },
    clear() {
      map.clear();
    },
  };
}

export class EvmAccountsStateManager {
  constructor(accounts) {
    this.accounts = accounts;
    this._checkpoints = [];
    this._originalStorageCache = createOriginalStorageCache(this);
  }

  get originalStorageCache() {
    return this._originalStorageCache;
  }

  _accountOf(address) {
    const addr = addressHex(address);
    const record = this.accounts.get(addr);
    const codeHex = this.accounts.codeOf(addr);
    const code = bytesOfHex(codeHex);
    return new Account(
      BigInt(record.nonce),
      record.balance,
      EMPTY_ROOT_BYTES,
      codeHashOf(codeHex),
      code.length,
    );
  }

  async getAccount(address) {
    const addr = addressHex(address);
    if (!this.accounts.has(addr)) return undefined;
    return this._accountOf(addr);
  }

  async putAccount(address, account) {
    const addr = addressHex(address);
    if (account === undefined) {
      this.accounts.deleteAccount(addr);
      return;
    }
    if (!this.accounts.has(addr)) this.accounts.setNonce(addr, Number(account.nonce));
    else this.accounts.setNonce(addr, Number(account.nonce));
    this.accounts.setBalance(addr, account.balance);
  }

  async modifyAccountFields(address, fields) {
    const addr = addressHex(address);
    if (!this.accounts.has(addr)) this.accounts.setNonce(addr, 0);
    if (fields.nonce !== undefined) this.accounts.setNonce(addr, Number(fields.nonce));
    if (fields.balance !== undefined) this.accounts.setBalance(addr, fields.balance);
  }

  async deleteAccount(address) {
    this.accounts.deleteAccount(addressHex(address));
  }

  async getCode(address) {
    return this.accounts.getCode(addressHex(address));
  }

  async getContractCode(address) {
    return this.getCode(address);
  }

  async putCode(address, code) {
    this.accounts.setCode(addressHex(address), code);
  }

  async putContractCode(address, code) {
    return this.putCode(address, code);
  }

  async getCodeSize(address) {
    return (await this.getCode(address)).length;
  }

  async getCodeHash(address) {
    return codeHashOf(this.accounts.codeOf(addressHex(address)));
  }

  async getStorage(address, key) {
    return bytesOfHex(this.accounts.getStorage(addressHex(address), key));
  }

  async getContractStorage(address, key) {
    return this.getStorage(address, key);
  }

  async putStorage(address, key, value) {
    this.accounts.setStorage(addressHex(address), key, valueHex(value));
  }

  async putContractStorage(address, key, value) {
    return this.putStorage(address, key, value);
  }

  async clearStorage(address) {
    this.accounts.clearStorage(addressHex(address));
  }

  async getStateRoot() {
    return bytesOfHex(this.accounts.root());
  }

  async checkpoint() {
    this._checkpoints.push(this.accounts.clone());
  }

  async commit() {
    if (this._checkpoints.length === 0) throw new Error("commit without checkpoint");
    this._checkpoints.pop();
  }

  async revert() {
    if (this._checkpoints.length === 0) throw new Error("revert without checkpoint");
    this.accounts.replaceFrom(this._checkpoints.pop());
  }

  getAppliedKey(key) {
    return keccak_256(key);
  }

  shallowCopy() {
    return new EvmAccountsStateManager(this.accounts.clone());
  }
}

export function createEvmAccountsStateManager(accounts) {
  return new EvmAccountsStateManager(accounts);
}
