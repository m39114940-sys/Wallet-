import test from "node:test";
import assert from "node:assert/strict";
import {
  FeeSustainabilityError,
  settleFeeSustainabilityPeriod,
  simulateFeeSustainability,
} from "../econ/fee-sustainability.js";

const policy = {
  validatorFeeBps: 7000,
  reserveFeeBps: 2000,
  burnFeeBps: 1000,
  validatorRewardContributionBps: 500,
  reserveFloorUnits: "1000000",
};

const settle = (overrides = {}) => settleFeeSustainabilityPeriod({
  feesTotalUnits: "1",
  priorReserveUnits: "2000000",
  grossValidatorRewardUnits: "10000000",
  requestedSubsidyUnits: "10000000",
  policy,
  ...overrides,
});

test("tiny-value transaction never requires a fee proportional to validator reward", () => {
  const result = settle();
  assert.equal(result.feesTotalUnits, "1");
  assert.equal(result.validatorFeeUnits, "1"); // all integer dust goes to validator share
  assert.equal(result.reserveFeeUnits, "0");
  assert.equal(result.burnedUnits, "0");
  assert.equal(result.feeAccountingBalanced, true);
});

test("0.0001 SNN fee splits into validator income, reserve funding, and burn", () => {
  const result = settle({
    feesTotalUnits: "100",
    priorReserveUnits: "0",
    grossValidatorRewardUnits: "0",
    requestedSubsidyUnits: "0",
  });
  assert.equal(result.feesTotalUnits, "100");
  assert.equal(result.validatorFeeUnits, "70");
  assert.equal(result.reserveFeeUnits, "20");
  assert.equal(result.burnedUnits, "10");
  assert.equal(result.feeAccountingBalanced, true);
});

test("validator reward contribution and reserve subsidy are fully accounted", () => {
  const result = settle();
  assert.equal(result.validatorReserveContributionUnits, "500000");
  assert.equal(result.validatorSubsidyUnits, "1500000");
  assert.equal(result.reserveAfterUnits, "1000000");
  assert.equal(result.validatorTotalIncomeUnits, "11000001");
  assert.equal(result.rewardAccountingBalanced, true);
  assert.equal(result.reserveFloorPreserved, true);
});

test("underfunded reserve cannot pay subsidy or cross the reserve floor", () => {
  const result = settle({ priorReserveUnits: "0" });
  assert.equal(result.validatorSubsidyUnits, "0");
  assert.equal(result.unfundedSubsidyUnits, "10000000");
  assert.equal(result.reserveAfterUnits, "500000");
  assert.equal(result.reserveFloorPreserved, false);
});

test("requested subsidy is capped by spendable reserve", () => {
  const result = settle({ requestedSubsidyUnits: "250000" });
  assert.equal(result.validatorSubsidyUnits, "250000");
  assert.equal(result.reserveAfterUnits, "2250000");
  assert.equal(result.unfundedSubsidyUnits, "0");
});

test("zero transactions do not create fee income or burn", () => {
  const result = settle({ feesTotalUnits: "0" });
  assert.equal(result.feesTotalUnits, "0");
  assert.equal(result.validatorFeeUnits, "0");
  assert.equal(result.reserveFeeUnits, "0");
  assert.equal(result.burnedUnits, "0");
});

test("invalid split and non-canonical units fail closed", () => {
  assert.throws(
    () => settle({ policy: { ...policy, burnFeeBps: 999 } }),
    (error) => error instanceof FeeSustainabilityError &&
      error.code === "FEE_SUSTAINABILITY_FEE_SPLIT_NOT_10000_BPS",
  );
  assert.throws(
    () => settle({ priorReserveUnits: "01" }),
    (error) => error instanceof FeeSustainabilityError &&
      error.code === "FEE_SUSTAINABILITY_AMOUNT_INVALID:priorReserveUnits",
  );
});

test("fee multiplication uses integer arithmetic for large volumes", () => {
  const result = settle({ feesTotalUnits: "7000000" });
  assert.equal(result.feesTotalUnits, "7000000");
  assert.equal(
    BigInt(result.validatorFeeUnits) + BigInt(result.reserveFeeUnits) + BigInt(result.burnedUnits),
    7000000n,
  );
});


test("multi-period simulation carries reserve forward and reports unfunded rewards", () => {
  const result = simulateFeeSustainability({
    initialReserveUnits: "0",
    policy,
    periods: [
      { feesTotalUnits: "100", grossValidatorRewardUnits: "0", requestedSubsidyUnits: "0" },
      { feesTotalUnits: "0", grossValidatorRewardUnits: "10000000", requestedSubsidyUnits: "1000000" },
      { feesTotalUnits: "3000000", grossValidatorRewardUnits: "0", requestedSubsidyUnits: "50000" },
    ],
  });
  assert.equal(result.periodCount, 3);
  assert.equal(result.initialReserveUnits, "0");
  assert.equal(result.totalFeesUnits, "3000100");
  assert.equal(result.totalValidatorFeeUnits, "2100070");
  assert.equal(result.totalReserveFeeUnits, "600020");
  assert.equal(result.totalBurnedUnits, "300010");
  assert.equal(result.totalValidatorReserveContributionUnits, "500000");
  assert.equal(result.totalValidatorSubsidyUnits, "50000");
  assert.equal(result.totalUnfundedSubsidyUnits, "1000000");
  assert.equal(result.finalReserveUnits, "1050020");
  assert.equal(result.periodsBelowReserveFloor, 2);
  assert.equal(result.feeAccountingBalanced, true);
  assert.equal(result.rewardAccountingBalanced, true);
  assert.equal(result.finalReserveFloorPreserved, true);
});

test("multi-period simulation rejects sparse, oversized, or malformed period input", () => {
  const sparse = new Array(2);
  assert.throws(
    () => simulateFeeSustainability({ initialReserveUnits: "0", policy, periods: sparse }),
    (error) => error instanceof FeeSustainabilityError &&
      error.code === "FEE_SUSTAINABILITY_PERIODS_INVALID",
  );
  assert.throws(
    () => simulateFeeSustainability({ initialReserveUnits: "0", policy, periods: new Array(10001).fill({
      feesTotalUnits: "0", grossValidatorRewardUnits: "0", requestedSubsidyUnits: "0",
    }) }),
    (error) => error instanceof FeeSustainabilityError &&
      error.code === "FEE_SUSTAINABILITY_PERIODS_INVALID",
  );
  assert.throws(
    () => simulateFeeSustainability({
      initialReserveUnits: "0",
      policy,
      periods: [{ feesTotalUnits: "0", grossValidatorRewardUnits: "0", requestedSubsidyUnits: "0", callerSaysFinalized: true }],
    }),
    (error) => error instanceof FeeSustainabilityError &&
      error.code === "FEE_SUSTAINABILITY_PERIOD_SCHEMA_INVALID:0",
  );
});


test("multi-period simulation preserves exact accounting beyond JavaScript safe integers", () => {
  const huge = "9007199254740993000";
  const result = simulateFeeSustainability({
    initialReserveUnits: "0",
    policy,
    periods: [{
      feesTotalUnits: huge,
      grossValidatorRewardUnits: huge,
      requestedSubsidyUnits: "0",
    }],
  });
  assert.equal(result.totalFeesUnits, huge);
  assert.equal(result.totalValidatorFeeUnits, "6305039478318695100");
  assert.equal(result.totalReserveFeeUnits, "1801439850948198600");
  assert.equal(result.totalBurnedUnits, "900719925474099300");
  assert.equal(result.totalValidatorReserveContributionUnits, "450359962737049650");
  assert.equal(result.rewardAccountingBalanced, true);
  assert.equal(result.feeAccountingBalanced, true);
});
