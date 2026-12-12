// Persist a ledger mutation as one UI-level operation. If storage fails after the
// in-memory ledger changed, rebuild the previous verified snapshot before surfacing
// the failure so the wallet never presents an unpersisted transfer as committed.
export async function persistLedgerMutation(ledger, mutate, save, restore) {
  if (!ledger || typeof ledger.toJSON !== "function" || typeof mutate !== "function" ||
      typeof save !== "function" || typeof restore !== "function") {
    throw new TypeError("invalid ledger persistence operation");
  }
  const previousSnapshot = ledger.toJSON();
  const result = await mutate(ledger);
  try {
    if (await save() !== true) throw new Error("ledger storage rejected the write");
  } catch (cause) {
    const restoredLedger = await restore(previousSnapshot);
    const error = new Error("ledger mutation was rolled back because persistence failed", { cause });
    error.code = "STORAGE_FAULT";
    error.restoredLedger = restoredLedger;
    throw error;
  }
  return result;
}
