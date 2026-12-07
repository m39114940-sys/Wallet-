// Isolated test-only model for distributed witness availability and failure cases.
// This is NOT a network protocol, cryptographic verifier, quorum policy, or signer gate.
import { InMemoryWitnessReferenceModel } from "./reference-model.mjs";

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

  const reachable = new Set(reachableWitnessIds);
  const accepted = [];
  const rejected = [];

  for (const witness of witnesses) {
    if (!witness || typeof witness.id !== "string" ||
        !(witness.store instanceof InMemoryWitnessReferenceModel)) {
      throw new TypeError("SIMULATION_WITNESS_INVALID");
    }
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

export function restoreWitnessFromSnapshot({ id, snapshot }) {
  return Object.freeze({
    id,
    store: InMemoryWitnessReferenceModel.restoreForTest(snapshot),
  });
}
