import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { Buffer } from "node:buffer";
import { decodeHybridSignatureEnvelope } from "../../node/hybrid-signature-envelope.js";
import { parseHybridKeyVault } from "../../chain/pqc/hybrid-key-vault.js";
import { decryptKeyfile } from "../../node/keyfile.js";
import { parseKeystoreFile } from "../../js/keystore.js";
import { decryptWallet } from "../../node/wallet-storage.js";
import { verifyStateSnapshot } from "../../node/state-snapshot.js";
import { TxSettlementLog } from "../../node/tx-settlement-log.js";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

test("B83: deterministic fuzz script reports no unnamed parser outcomes", () => {
  const script = join(process.cwd(), "scripts", "fuzz-parsers.mjs");
  const output = execFileSync(process.execPath, [script, "--seed=20261230", "--iterations=50"], {
    encoding: "utf8",
    timeout: 25000,
  });
  const report = JSON.parse(output);
  assert.equal(report.seed, 20261230);
  assert.equal(report.iterations, 50);
  assert.equal(report.unnamedTotal, 0);
  for (const target of Object.values(report.targets)) {
    assert.equal(target.unnamed, 0);
    assert.equal(target.unexpected_return, 0);
  }
});

test("B83: malformed direct inputs fail closed with named errors", async () => {
  assert.throws(() => decodeHybridSignatureEnvelope(Buffer.from([1, 2, 3])), (error) => Boolean(error && error.code));
  assert.throws(() => parseHybridKeyVault("not json"), (error) => Boolean(error && error.code));
  assert.throws(() => decryptKeyfile({ version: 99 }, "pass"), (error) => Boolean(error && error.code));
  assert.throws(() => parseKeystoreFile("not json"), (error) => error instanceof Error);
  assert.throws(() => decryptWallet(Buffer.from([1, 2, 3]), "pass"), (error) => Boolean(error && error.code));
  assert.rejects(() => verifyStateSnapshot({ manifest: null, blocks: [], config: { chainId: "x" } }), (error) => Boolean(error && error.code));
});

test("B83: corrupt settlement log file fails closed on load", () => {
  const dir = mkdtempSync(join(tmpdir(), "b83-"));
  const file = join(dir, "settlement.json");
  writeFileSync(file, "{not valid json");
  const log = new TxSettlementLog(file, { identity: "id" });
  assert.throws(() => log.load(), (error) => Boolean(error && error.code));
  rmSync(dir, { recursive: true, force: true });
});