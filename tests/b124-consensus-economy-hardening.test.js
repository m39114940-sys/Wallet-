import { test } from "node:test";
import assert from "node:assert/strict";

import { PROTOCOL_CONFIG, validateProtocolConfig } from "../node/protocol-config.js";
import {
  checkFeeBounds, assertFeeBounds, feeBounds, FEE_BELOW_FLOOR, FEE_ABOVE_CEILING, FEE_INVALID,
} from "../node/fee-bounds.js";
import { walletStatus } from "../node/wallet-api.js";
import {
  DEFAULT_BURN_RATE_BPS, RewardDistributor,
} from "../node/economic-rewards.js";
import {
  CONSENSUS_SIGNATURE_VERSION_LEGACY,
  CONSENSUS_SIGNATURE_VERSION_HYBRID,
  CONSENSUS_SIGNATURE_DOWNGRADE_CODE,
  assertMessageSignatureVersion,
  declaredVersion,
} from "../node/consensus-signature-policy.js";

test("B124: fee bounds and hybrid flags are validated at load", () => {
  const clone = () => structuredClone(PROTOCOL_CONFIG);
  assert.doesNotThrow(() => validateProtocolConfig(clone()));

  const inverted = clone();
  inverted.fees.maxFeeUnits = inverted.fees.minFeeUnits - 1;
  assert.throws(() => validateProtocolConfig(inverted), { code: "PROTOCOL_CONFIG_INVALID" });

  const zeroFloor = clone();
  zeroFloor.fees.minFeeUnits = 0;
  assert.throws(() => validateProtocolConfig(zeroFloor), { code: "PROTOCOL_CONFIG_INVALID" });

  const badFlag = clone();
  badFlag.hybrid.legacyAccepted = "yes";
  assert.throws(() => validateProtocolConfig(badFlag), { code: "PROTOCOL_CONFIG_INVALID" });

  const extra = clone();
  extra.fees.extra = 5;
  assert.throws(() => validateProtocolConfig(extra), { code: "PROTOCOL_CONFIG_INVALID" });
});

test("B124: fee bounds enforce the floor, the ceiling, and keep a zero fee valid", () => {
  const { min, max } = feeBounds();
  assert.deepEqual(checkFeeBounds(0), { ok: true, code: null });
  assert.deepEqual(checkFeeBounds(min), { ok: true, code: null });
  assert.deepEqual(checkFeeBounds(BigInt(max)), { ok: true, code: null });
  assert.equal(checkFeeBounds(max + 1).code, FEE_ABOVE_CEILING);
  assert.equal(checkFeeBounds(-1).code, FEE_INVALID);
  assert.equal(checkFeeBounds(1.5).code, FEE_INVALID);
  assert.equal(checkFeeBounds("10").code, FEE_INVALID);
  assert.throws(() => assertFeeBounds(max + 1), { code: FEE_ABOVE_CEILING });
  // The wallet status the API returns carries the same bounds.
  const status = walletStatus({ status: () => ({ chainId: "c", height: 0, tipHash: "h" }), nextFee: () => 0n });
  assert.deepEqual(status.feeBounds, { min, max });
});

test("B124: the documented 5% burn rate applies and funds itself from the treasury bucket", () => {
  assert.equal(DEFAULT_BURN_RATE_BPS, 500n);
  const distributor = new RewardDistributor();
  assert.equal(distributor.burnRateBps, 500n);
  assert.equal(distributor.burnAmount(10_000n), 500n);
  assert.equal(distributor.burnAmount(0n), 0n);

  const withoutBurn = distributor.splitFee(1_000n, { validators: 9000n, miners: 0n, treasury: 1000n });
  const explicitBurn = distributor.splitFee(1_000n, { validators: 9000n, miners: 0n, treasury: 500n, burn: 500n });
  assert.deepEqual(withoutBurn, explicitBurn);
  assert.equal(withoutBurn.burn, 50n);

  assert.throws(
    () => distributor.splitFee(1_000n, { validators: 9900n, miners: 0n, treasury: 100n }),
    { code: "REWARD_SPLIT_BURN_UNFUNDED" },
  );
  assert.throws(() => new RewardDistributor({ burnRateBps: 10001n }), { code: "REWARD_CONFIG_INVALID" });
});

test("B124: a legacy signature is rejected on a hybrid-required consensus path", () => {
  const hybridPath = { hybridEnabled: true, pathSupportsHybrid: true };
  assert.equal(declaredVersion({}), CONSENSUS_SIGNATURE_VERSION_LEGACY);
  assert.equal(
    assertMessageSignatureVersion({}, { ...hybridPath, legacyAllowed: true }),
    CONSENSUS_SIGNATURE_VERSION_LEGACY,
  );
  assert.throws(
    () => assertMessageSignatureVersion({}, hybridPath),
    { code: CONSENSUS_SIGNATURE_DOWNGRADE_CODE },
  );
  assert.throws(
    () => assertMessageSignatureVersion({ signatureVersion: CONSENSUS_SIGNATURE_VERSION_LEGACY }, hybridPath),
    { code: CONSENSUS_SIGNATURE_DOWNGRADE_CODE },
  );
  assert.equal(
    assertMessageSignatureVersion({ signatureVersion: CONSENSUS_SIGNATURE_VERSION_HYBRID }, hybridPath),
    CONSENSUS_SIGNATURE_VERSION_HYBRID,
  );
  // A legacy path never demands the hybrid suite.
  assert.equal(
    assertMessageSignatureVersion({}, { hybridEnabled: false, pathSupportsHybrid: true }),
    CONSENSUS_SIGNATURE_VERSION_LEGACY,
  );
  assert.throws(
    () => assertMessageSignatureVersion({ signatureVersion: 7 }, hybridPath),
    { code: "CONSENSUS_SIGNATURE_VERSION_UNSUPPORTED" },
  );
  assert.throws(
    () => assertMessageSignatureVersion({ signatureVersion: "2" }, hybridPath),
    { code: "CONSENSUS_SIGNATURE_VERSION_UNSUPPORTED" },
  );
});
