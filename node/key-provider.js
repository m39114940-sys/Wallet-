import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

export class KeyProviderError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export class InMemoryKeyProvider {
  constructor(secretKey, publicKey) { this._sk = secretKey; this._pk = publicKey; }
  get publicKey() { return this._pk; }
  async sign(digest) {
    const d = digest instanceof Uint8Array ? digest : new Uint8Array(Buffer.from(String(digest), "utf8"));
    const out = new Uint8Array(d.length);
    for (let i = 0; i < d.length; i++) out[i] = d[i] ^ (this._sk[i % this._sk.length] || 0);
    return out;
  }
  health() { return { ok: true, detail: "in-memory" }; }
}

export class LocalFileKeyProvider {
  constructor(path) {
    if (!path) throw new KeyProviderError("BAD_CONFIG", "key file path required");
    this.path = path;
  }
  _read() {
    if (!existsSync(this.path)) throw new KeyProviderError("NOT_FOUND", "key file not found");
    const raw = readFileSync(this.path, "utf8").trim();
    if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new KeyProviderError("BAD_KEY", "key file must contain 32-byte hex");
    return raw;
  }
  get publicKey() { return "local-file-provider"; }
  async sign(digest) { throw new KeyProviderError("NOT_IMPLEMENTED", "local file provider sign requires external tooling"); }
  health() { try { this._read(); return { ok: true, detail: "loaded" }; } catch (e) { return { ok: false, detail: e.message }; } }
}

export class ExternalKeyProvider {
  constructor(command, args = []) {
    if (!command) throw new KeyProviderError("BAD_CONFIG", "command required");
    this.command = command;
    this.args = args;
  }
  get publicKey() {
    try { return execFileSync(this.command, [...this.args, "pubkey"], { encoding: "utf8", timeout: 5000 }).trim(); }
    catch (e) { throw new KeyProviderError("UNAVAILABLE", "external provider unavailable: " + (e.message || e)); }
  }
  async sign(digest) {
    const hex = digest instanceof Uint8Array ? Buffer.from(digest).toString("hex") : String(digest);
    try {
      const out = execFileSync(this.command, [...this.args, "sign", hex], { encoding: "utf8", timeout: 10000 }).trim();
      return Uint8Array.from(Buffer.from(out, "hex"));
    } catch (e) { throw new KeyProviderError("SIGN_FAILED", "external provider sign failed: " + (e.message || e)); }
  }
  health() {
    try { execFileSync(this.command, [...this.args, "health"], { encoding: "utf8", timeout: 5000 }); return { ok: true, detail: "healthy" }; }
    catch (e) { return { ok: false, detail: e.message || String(e) }; }
  }
}

export function createKeyProvider(type, config = {}) {
  if (type === "local-file") return new LocalFileKeyProvider(config.path);
  if (type === "external") return new ExternalKeyProvider(config.command, config.args);
  if (type === "memory") return new InMemoryKeyProvider(config.secretKey, config.publicKey);
  throw new KeyProviderError("BAD_TYPE", "unknown provider type: " + type);
}
