import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { Buffer } from "node:buffer";
import { decodeHybridSignatureEnvelope } from "../../node/hybrid-signature-envelope.js";
import { parseHybridKeyVault } from "../../chain/pqc/hybrid-key-vault.js";
import { decryptKeyfile } from "../../node/keyfile.js";
import { parseKeystoreFile } from "../../js/keystore.js";
import { decryptWallet, encryptWallet, WALLET_FORMAT_VERSION } from "../../node/wallet-storage.js";
import { verifyStateSnapshot } from "../../node/state-snapshot.js";
import { TxSettlementLog } from "../../node/tx-settlement-log.js";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

test("B83: deterministic fuzz script reaches deep validation with no unnamed outcome", () => {
  const script = join(process.cwd(), "scripts", "fuzz-parsers.mjs");
  const output = execFileSync(process.execPath, [script, "--seed=20261230", "--iterations=50"], {
    encoding: "utf8",
    timeout: 90000,
  });
  const report = JSON.parse(output);
  assert.equal(report.seed, 20261230);
  assert.equal(report.iterations, 50);
  assert.equal(report.unnamedTotal, 0);
  for (const [name, target] of Object.entries(report.targets)) {
    assert.equal(target.unnamed, 0, name + " threw an unclassifiable error");
  }
  // Deep coverage: valid seeds are mutated, so validation after the magic and
  // version check must fire, not only the first gate.
  assert.ok(report.targets.decodeHybridSignatureEnvelope.distinctCodes.includes("HYBRID_SIGNATURE_PAYLOAD_HASH_MISMATCH"));
  assert.ok(report.targets.decodeHybridSignatureEnvelope.distinctCodes.length >= 2);
  assert.ok(report.targets.decryptWallet.distinctCodes.length >= 2);
  assert.ok(report.targets.verifyStateSnapshot.distinctCodes.length >= 3);
  assert.ok(report.targets.txSettlementLogLoad.distinctCodes.length >= 2);
  for (const name of ["decodeHybridSignatureEnvelope", "decryptKeyfile", "decryptWallet", "txSettlementLogLoad"]) {
    assert.ok(report.targets[name].named > 0, name + " never rejected a mutation");
  }
  // The canonical base64 fix: no mutated wallet blob is accepted.
  assert.equal(report.targets.decryptWallet.accepted, 0);
  // The keystore parser rejects unreadable files with a message-only Error.
  assert.ok(report.targets.parseKeystoreFile.message_only > 0);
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
test("B83: wallet blob rejects non-canonical base64 (one serialized form per wallet)", () => {
  const wallet = { version: WALLET_FORMAT_VERSION, createdAt: 1, accounts: [], metadata: null };
  const blob = encryptWallet(wallet, "password123");
  assert.deepEqual(decryptWallet(blob, "password123"), wallet);
  // Reproduced by the fuzzer: changing the tag's last base64 character still
  // decoded to the same 16 bytes and decrypted the same wallet, so two
  // different strings described one wallet. Every field must now be canonical.
  const hasCode = (error) => Boolean(error && typeof error.code === "string");
  for (const field of ["salt", "iv", "tag", "ct"]) {
    const value = blob[field];
    const bads = ["", " ", "!!!!", value + "=", value + "A", value.slice(0, -2) + "!!",
      value.slice(0, -1) + (value.slice(-1) === "a" ? "b" : "a")]
      .filter((bad) => bad !== value);
    for (const bad of bads) {
      assert.throws(() => decryptWallet({ ...blob, [field]: bad }, "password123"), hasCode,
        field + " accepted " + JSON.stringify(bad));
    }
  }
});
