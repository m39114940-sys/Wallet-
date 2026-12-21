const MICRO = 1000000n;
const BPS = 10000n;
function parseSnn(value) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)(?:\.[0-9]{1,6})?$/.test(value)) throw new TypeError("Fee must have at most 6 decimals.");
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * MICRO + BigInt((fraction + "000000").slice(0, 6));
}
function formatSnn(units) {
  if (typeof units !== "bigint" || units < 0n) throw new TypeError("Invalid units.");
  const whole = units / MICRO;
  const fraction = String(units % MICRO).padStart(6, "0").replace(/0+$/, "");
  return fraction ? String(whole) + "." + fraction : String(whole);
}
function formatRateSnn(numeratorMicroSnn, denominatorWorkUnits) {
  if (typeof numeratorMicroSnn !== "bigint" || typeof denominatorWorkUnits !== "bigint" || denominatorWorkUnits < 1n) throw new TypeError("Invalid rate ratio.");
  const scaled = numeratorMicroSnn * 1000000n / denominatorWorkUnits;
  const whole = scaled / 1000000000000n;
  const fraction = String(scaled % 1000000000000n).padStart(12, "0").replace(/0+$/, "");
  return fraction ? String(whole) + "." + fraction : String(whole);
}
export function simulateEconomics({ transactionsPerDay, feePerTransactionSnn, days = 365, eligibleFounderTransactions = transactionsPerDay * days, validatorWorkUnitsPerDay = [100, 1000, 10000] }) {
  if (!Number.isSafeInteger(transactionsPerDay) || transactionsPerDay < 0 || !Number.isSafeInteger(days) || days < 1 || !Number.isSafeInteger(eligibleFounderTransactions) || eligibleFounderTransactions < 0 || !Array.isArray(validatorWorkUnitsPerDay) || validatorWorkUnitsPerDay.some(n => !Number.isSafeInteger(n) || n < 1)) throw new TypeError("Invalid simulation dimensions.");
  const totalFees = BigInt(transactionsPerDay) * BigInt(days) * parseSnn(feePerTransactionSnn);
  const burned = totalFees * 200n / BPS;
  const operations = totalFees * 100n / BPS;
  const validators = totalFees - burned - operations;
  const founderDue = BigInt(Math.floor(eligibleFounderTransactions / 1000)) * 100n;
  const founderPaid = founderDue < operations ? founderDue : operations;
  const breakEven = validatorWorkUnitsPerDay.map(n => {
    return { workUnitsPerDay: n, annualWorkUnits: String(BigInt(n) * BigInt(days)), maximumFullyFundedRateSnnPerUnit: formatRateSnn(validators, BigInt(n) * BigInt(days)) };
  });
  return {
    assumptions: { transactionsPerDay, feePerTransactionSnn, days, eligibleFounderTransactions, feeSplitBps: { validators: 9700, burn: 200, operations: 100 }, currentLedgerPrecision: "6 decimals", noReserve: true, noDeficitReimbursement: true, noShortfallIssuance: true },
    totalsSnn: { fees: formatSnn(totalFees), validatorPool: formatSnn(validators), burned: formatSnn(burned), operationsPool: formatSnn(operations), founderRewardDue: formatSnn(founderDue), founderRewardPaid: formatSnn(founderPaid), founderRewardUnpaidAndForfeited: formatSnn(founderDue - founderPaid), operationsRemaining: formatSnn(operations - founderPaid) },
    validatorBreakEven: breakEven,
    invariants: { feeConservation: validators + burned + operations === totalFees, founderPaidOnlyFromOperations: founderPaid <= operations, noDebtOrMinting: true },
    exclusions: ["No miner subsidy is calculated because its amount and halving schedule are unapproved.", "No fixed validator reward rate is invented.", "No token price or operating cost is assumed."]
  };
}
export function runMatrix() {
  return [100, 10000, 1000000].flatMap(t => ["0.000001", "0.0001", "0.001"].map(f => simulateEconomics({ transactionsPerDay: t, feePerTransactionSnn: f })));
}
if (process.argv[1] && import.meta.url === new URL("file://" + process.argv[1]).href) process.stdout.write(JSON.stringify({ model: "SNN fixed-work no-reserve simulation v1", scenarios: runMatrix() }, null, 2) + "\n");
