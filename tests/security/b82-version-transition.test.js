import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createKeystore, parseKeystoreFile } from "../../js/keystore.js";
import {
  encryptKeyfile,
  decryptKeyfile,
  KEYFILE_VERSION,
} from "../../node/keyfile.js";
import {
  encryptWallet,
  decryptWallet,
  WALLET_FORMAT_VERSION,
} from "../../node/wallet-storage.js";
import { verifyStateSnapshot, STATE_SNAPSHOT_VERSION } from "../../node/state-snapshot.js";
import {
  encodeHybridSignatureEnvelope,
  decodeHybridSignatureEnvelope,
  HYBRID_SIGNATURE_ENVELOPE_VERSION,
} from "../../node/hybrid-signature-envelope.js";
import { verifyVersionedSignature, LEGACY_ED25519_VERSION, HYBRID_SIGNATURE_VERSION } from "../../chain/pqc/hybrid-signature.js";
import { encodeHybridConsensusPayload } from "../../node/hybrid-validator-envelope.js";
import { parseHybridKeyVault, createLockedHybridKeyPair } from "../../chain/pqc/hybrid-key-vault.js";

const PASS = "correct horse battery";
const FAST = 100_000;

const payload = encodeHybridConsensusPayload({
  chainId: "snn-hybrid-test",
  protocolVersion: 1,
  operation: "prevote",
  validatorId: "a".repeat(64),
  height: 12,
  round: 3,
  targetHash: "b".repeat(64),
});

const sample = {
  payload,
  ed25519KeyId: "1".repeat(64),
  ed25519Signature: Buffer.alloc(64, 0x11),
  mldsa65KeyId: "2".repeat(64),
  mldsa65Signature: Buffer.alloc(3309, 0x22),
};

test("B82: hybrid signature envelope supported version decodes", () => {
  const encoded = encodeHybridSignatureEnvelope(sample);
  const decoded = decodeHybridSignatureEnvelope(encoded);
  assert.equal(encoded[4], HYBRID_SIGNATURE_ENVELOPE_VERSION);
  assert.deepEqual(decoded.payload, payload);
});

test("B82: hybrid signature envelope round-trips bytes unchanged", () => {
  const encoded = encodeHybridSignatureEnvelope(sample);
  const decoded = decodeHybridSignatureEnvelope(encoded);
  const reencoded = encodeHybridSignatureEnvelope({
    payload: decoded.payload,
    ed25519KeyId: decoded.ed25519KeyId,
    ed25519Signature: decoded.ed25519Signature,
    mldsa65KeyId: decoded.mldsa65KeyId,
    mldsa65Signature: decoded.mldsa65Signature,
  });
  assert.deepEqual(reencoded, encoded);
});

test("B82: hybrid signature envelope newer version is rejected", () => {
  const encoded = Buffer.from(encodeHybridSignatureEnvelope(sample));
  encoded[4] = HYBRID_SIGNATURE_ENVELOPE_VERSION + 1;
  assert.throws(() => decodeHybridSignatureEnvelope(encoded), {
    code: "HYBRID_SIGNATURE_VERSION_OR_MAGIC_INVALID",
  });
});

test("B82: hybrid signature envelope missing version byte is rejected", () => {
  const encoded = Buffer.from(encodeHybridSignatureEnvelope(sample)).subarray(0, 4);
  assert.throws(() => decodeHybridSignatureEnvelope(encoded), {
    code: "HYBRID_SIGNATURE_ENCODING_LENGTH",
  });
});

test("B82: versioned signature dispatcher rejects unknown and non-integer versions", () => {
  assert.throws(() => verifyVersionedSignature({ version: 99, envelope: Buffer.alloc(10) }, { enabled: true }), {
    code: "UNSUPPORTED_SIGNATURE_VERSION",
  });
  assert.throws(() => verifyVersionedSignature({ version: 1.5, envelope: Buffer.alloc(10) }, { enabled: true }), {
    code: "UNSUPPORTED_SIGNATURE_VERSION",
  });
  assert.throws(() => verifyVersionedSignature({ version: null, envelope: Buffer.alloc(10) }, { enabled: true }), {
    code: "UNSUPPORTED_SIGNATURE_VERSION",
  });
});

test("B82: keyfile supported version reads and newer version is rejected", () => {
  const file = encryptKeyfile(
    {
      publicKey: "ab".repeat(32),
      privateKeyDer: "cd".repeat(48),
      tls: { key: "k", cert: "c" },
    },
    PASS,
    FAST,
  );
  assert.equal(file.version, KEYFILE_VERSION);
  assert.deepEqual(decryptKeyfile(file, PASS).publicKey, "ab".repeat(32));
  assert.throws(() => decryptKeyfile({ ...file, version: KEYFILE_VERSION + 1 }, PASS), {
    code: "BAD_KEYFILE",
  });
});

test("B82: keystore supported version reads and newer version is rejected", async () => {
  const { keystore } = await createKeystore(PASS, FAST);
  const parsed = parseKeystoreFile(JSON.stringify(keystore));
  assert.equal(parsed.version, 2);
  const legacyShaped = { ...keystore, version: 3 };
  assert.throws(() => parseKeystoreFile(JSON.stringify(legacyShaped)), /الإصدار 2/);
});

test("B82: wallet supported version reads and newer version is rejected", () => {
  const wallet = {
    version: WALLET_FORMAT_VERSION,
    createdAt: 1,
    accounts: [],
    metadata: null,
  };
  const blob = encryptWallet(wallet, "password123");
  assert.equal(blob.version, WALLET_FORMAT_VERSION);
  const restored = decryptWallet(blob, "password123");
  assert.equal(restored.version, WALLET_FORMAT_VERSION);
  assert.throws(() => decryptWallet({ ...blob, version: WALLET_FORMAT_VERSION + 1 }, "password123"), {
    code: "WALLET_VERSION_INVALID",
  });
});

test("B82: state snapshot newer version is rejected", async () => {
  const manifest = {
    format: "snn-state-snapshot",
    version: STATE_SNAPSHOT_VERSION + 1,
    chainId: "test-chain",
    genesisHash: "0".repeat(64),
    height: 0,
    stateRoot: null,
    timestamp: 0,
    transactionCount: 0,
    segmentCount: 0,
    segments: [],
  };
  await assert.rejects(
    () => verifyStateSnapshot({ manifest, config: { chainId: "test-chain" } }),
    { code: "SNAPSHOT_BAD_VERSION" },
  );
});

test("B82: hybrid key vault newer version is rejected", async () => {
  const created = await createLockedHybridKeyPair(PASS, { enabled: true, iterations: FAST });
  const vault = created.vault;
  assert.equal(vault.version, 1);
  const parsed = parseHybridKeyVault(vault);
  assert.equal(parsed.version, 1);
  assert.throws(() => parseHybridKeyVault({ ...vault, version: 2 }), {
    code: "HYBRID_KEY_VAULT_INVALID",
  });
});
test("B82: older, zero and non-integer versions are rejected, not silently downgraded", () => {
  const encoded = Buffer.from(encodeHybridSignatureEnvelope(sample));
  for (const version of [0, 2, 0xff]) {
    const tampered = Buffer.from(encoded);
    tampered[4] = version;
    assert.throws(() => decodeHybridSignatureEnvelope(tampered), {
      code: "HYBRID_SIGNATURE_VERSION_OR_MAGIC_INVALID",
    });
  }
  assert.deepEqual(decodeHybridSignatureEnvelope(Buffer.from(encoded)).payload, payload);
});

test("B82: keyfile and wallet reject missing or non-integer versions", () => {
  const file = encryptKeyfile(
    { publicKey: "ab".repeat(32), privateKeyDer: "cd".repeat(48), tls: { key: "k", cert: "c" } },
    PASS,
    FAST,
  );
  for (const version of [undefined, null, "1", 0, 1.5, -1]) {
    assert.throws(() => decryptKeyfile({ ...file, version }, PASS), { code: "BAD_KEYFILE" });
  }
  assert.deepEqual(decryptKeyfile(file, PASS).publicKey, "ab".repeat(32));

  const wallet = { version: WALLET_FORMAT_VERSION, createdAt: 1, accounts: [], metadata: null };
  const blob = encryptWallet(wallet, "password123");
  for (const version of [undefined, null, 0, -1]) {
    assert.throws(() => decryptWallet({ ...blob, version }, "password123"), { code: "WALLET_VERSION_INVALID" });
  }
});
