// Ledger and transaction-apply invariants (Piece 17, roadmap 2.3).
// These checks run on every applied block transaction set after the per-change
// checks inside js/ledger.js. They verify committed-block membership, single-use
// nonces, and the supply delta of the touched accounts against explicit records.

export class LedgerInvariantError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "LedgerInvariantError";
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new LedgerInvariantError(code, message);
};

const asBigInt = (value) => (typeof value === "bigint" ? value : BigInt(value ?? "0"));

// A transaction may only be applied when its id is in the committed block's transaction list.
export function assertTransactionInBlock(block, txId, idOf = null) {
  if (block === null || typeof block !== "object" || !Array.isArray(block.txs)) {
    fail("TX_NOT_IN_COMMITTED_BLOCK", "Committed block has no transaction list.");
  }
  const found = typeof txId === "string" && block.txs.some((entry) => {
    if (entry === txId) return true;
    return idOf !== null && entry !== null && typeof entry === "object" && idOf(entry) === txId;
  });
  if (!found) {
    fail("TX_NOT_IN_COMMITTED_BLOCK", "Transaction is not in the committed block.");
  }
}

// Checks one applied set of records against the ledger state before and after the set.
// `before` and `after` are ledger JSON snapshots ({ balances, nonces, transactions }).
export function assertLedgerBatchInvariants({ before, after, entries }) {
  if (!before || !after || !Array.isArray(entries)) {
    fail("LEDGER_SUPPLY_INVARIANT", "Ledger invariant inputs are missing.");
  }
  const deltas = new Map();
  const nonces = new Map(Object.entries(before.nonces ?? {}));
  let allowedSupplyDelta = 0n;
  const addDelta = (address, amount) => {
    deltas.set(address, (deltas.get(address) ?? 0n) + amount);
  };
  for (const record of entries) {
    if (record === null || typeof record !== "object") {
      fail("LEDGER_SUPPLY_INVARIANT", "Applied ledger record is invalid.");
    }
    const amount = asBigInt(record.amount);
    if (amount <= 0n) fail("LEDGER_SUPPLY_INVARIANT", "Applied ledger amount must be positive.");
    if (record.type === "transfer") {
      if (typeof record.from !== "string" || typeof record.to !== "string" ||
          record.from === record.to) {
        fail("LEDGER_SUPPLY_INVARIANT", "Transfer must have distinct sender and recipient.");
      }
      // One debit and one matching credit in the same applied record.
      addDelta(record.from, -amount);
      addDelta(record.to, amount);
      const expected = nonces.get(record.from) ?? 0;
      if (!Number.isSafeInteger(record.nonce) || record.nonce < 0 || record.nonce !== expected) {
        fail("NONCE_ALREADY_USED", "Sender nonce was already used or does not follow the ledger nonce.");
      }
      nonces.set(record.from, expected + 1);
    } else if (record.type === "protocol") {
      if (typeof record.from !== "string") {
        fail("LEDGER_SUPPLY_INVARIANT", "Protocol entry is missing its source account.");
      }
      addDelta(record.from, -amount);
      if (record.to === null) {
        // Explicit burn: supply of touched accounts decreases by the burned amount.
        allowedSupplyDelta -= amount;
      } else if (typeof record.to === "string") {
        addDelta(record.to, amount);
      } else {
        fail("LEDGER_SUPPLY_INVARIANT", "Protocol entry has an invalid destination.");
      }
    } else if (record.type === "genesis" || record.type === "issue" || record.type === "faucet") {
      if (typeof record.to !== "string") {
        fail("LEDGER_SUPPLY_INVARIANT", "Mint entry has an invalid destination.");
      }
      addDelta(record.to, amount);
      allowedSupplyDelta += amount;
    } else {
      fail("LEDGER_SUPPLY_INVARIANT", "Applied ledger record has an unknown type.");
    }
  }

  let yieldedSupplyDelta = 0n;
  for (const [address, expectedDelta] of deltas) {
    const beforeBalance = asBigInt(before.balances?.[address] ?? "0");
    const afterBalance = asBigInt(after.balances?.[address] ?? "0");
    const actualDelta = afterBalance - beforeBalance;
    if (actualDelta !== expectedDelta) {
      fail("LEDGER_SUPPLY_INVARIANT", `Account ${address} balance does not match its applied entries.`);
    }
    yieldedSupplyDelta += actualDelta;
  }
  if (yieldedSupplyDelta !== allowedSupplyDelta) {
    fail("LEDGER_SUPPLY_INVARIANT", "Touched-account supply change does not match explicit mint/burn entries.");
  }
  for (const [address, expectedNonce] of nonces) {
    if (expectedNonce === (before.nonces?.[address] ?? 0)) continue;
    if (after.nonces?.[address] !== expectedNonce) {
      fail("LEDGER_NONCE_INVARIANT", `Account ${address} nonce does not match its applied transfers.`);
    }
  }
}
