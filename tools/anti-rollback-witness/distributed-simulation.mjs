// Isolated test-only model for distributed witness availability and failure cases.
// This is NOT a network protocol, cryptographic verifier, quorum policy, or signer gate.
import { isDeepStrictEqual } from "node:util";
import { InMemoryWitnessReferenceModel, witnessSlotKey } from "./reference-model.mjs";

export function evaluateWitnessSet({
  witnesses,
  request,
  reachableWitnessIds,
  quorum,
}) {
  if (!Array.isArray(witnesses) || witnesses.length === 0 ||
      !Number.isSafeInteger(quorum) || quorum < 1 || quorum > witnesses.length ||
      !Array.isArray(reachableWitnessIds)) {
    throw new TypeError("SIMULATION_CONFIGURATION_INVALID");
  }

  const witnessIds = new Set();
  const witnessStores = new Set();
  for (const witness of witnesses) {
    if (!witness || typeof witness.id !== "string" || witness.id.length === 0 ||
        !(witness.store instanceof InMemoryWitnessReferenceModel)) {
      throw new TypeError("SIMULATION_WITNESS_INVALID");
    }
    if (witnessIds.has(witness.id)) {
      throw new TypeError("SIMULATION_WITNESS_ID_DUPLICATE");
    }
    if (witnessStores.has(witness.store)) {
      throw new TypeError("SIMULATION_WITNESS_STORE_NOT_INDEPENDENT");
    }
    witnessIds.add(witness.id);
    witnessStores.add(witness.store);
  }

  if (reachableWitnessIds.some((id) => typeof id !== "string" ||
      !witnessIds.has(id)) || new Set(reachableWitnessIds).size !== reachableWitnessIds.length) {
    throw new TypeError("SIMULATION_REACHABLE_SET_INVALID");
  }

  const reachable = new Set(reachableWitnessIds);
  const accepted = [];
  const rejected = [];

  for (const witness of witnesses) {
    if (!reachable.has(witness.id)) continue;

    try {
      const result = witness.store.reserve(request);
      accepted.push({ witnessId: witness.id, receipt: result.receipt });
    } catch (error) {
      rejected.push({ witnessId: witness.id, code: error?.code ?? "UNKNOWN" });
    }
  }

  return Object.freeze({
    ready: accepted.length >= quorum,
    quorum,
    acceptedWitnessIds: Object.freeze(accepted.map((item) => item.witnessId)),
    rejected: Object.freeze(rejected),
    // The simulation intentionally exposes no signer or production callback.
  });
}

export function createWitnessFleet({ ids, policyGeneration = 1 }) {
  if (!Array.isArray(ids) || ids.length === 0 ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => typeof id !== "string" || id.length === 0)) {
    throw new TypeError("SIMULATION_WITNESS_IDS_INVALID");
  }
  return ids.map((id) => ({
    id,
    // Separate model instance per simulated host; no shared mutable store.
    store: new InMemoryWitnessReferenceModel({ policyGeneration }),
  }));
}

export function restoreWitnessFromSnapshot({ id, snapshot, expectedPolicyGeneration }) {
  // Reconstruct only through the public model operations available on this branch.
  // This remains a test-only replay helper, not a production snapshot restore API.
  if (typeof id !== "string" || id.length === 0 ||
      !Number.isSafeInteger(expectedPolicyGeneration) || expectedPolicyGeneration < 1 ||
      !snapshot || typeof snapshot !== "object" ||
      snapshot.policyGeneration !== expectedPolicyGeneration ||
      !Number.isSafeInteger(snapshot.policyGeneration) ||
      !Number.isSafeInteger(snapshot.sequence) || snapshot.sequence < 0 ||
      !Array.isArray(snapshot.records) || !Array.isArray(snapshot.conflicts) ||
      snapshot.sequence !== snapshot.records.length) {
    throw new TypeError("SIMULATION_SNAPSHOT_INVALID");
  }

  const store = new InMemoryWitnessReferenceModel({
    policyGeneration: snapshot.policyGeneration,
  });
  const records = [...snapshot.records].sort(
    (left, right) => left?.[1]?.witnessSequence - right?.[1]?.witnessSequence,
  );
  for (const entry of records) {
    if (!Array.isArray(entry) || entry.length !== 2 ||
        typeof entry[0] !== "string" ||
        !entry[1] || typeof entry[1] !== "object") {
      throw new TypeError("SIMULATION_SNAPSHOT_INVALID");
    }
    const { witnessSequence, outcome, ...request } = entry[1];
    if (entry[0] !== witnessSlotKey(request)) {
      throw new TypeError("SIMULATION_SNAPSHOT_INVALID");
    }
    const result = store.reserve(request);
    if (result.receipt.witnessSequence !== witnessSequence || outcome !== "reserved") {
      throw new TypeError("SIMULATION_SNAPSHOT_INVALID");
    }
  }
  for (const conflict of snapshot.conflicts) {
    try {
      store.reserve(conflict?.rejected);
      throw new TypeError("SIMULATION_SNAPSHOT_INVALID");
    } catch (error) {
      if (error?.code !== "WITNESS_SLOT_CONFLICT") throw error;
    }
  }
  if (!isDeepStrictEqual(store.conflicts, snapshot.conflicts)) {
    throw new TypeError("SIMULATION_SNAPSHOT_INVALID");
  }
  return Object.freeze({ id, store });
}
