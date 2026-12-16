# Secure Compute — Future Task Protocol

**Status:** Proposed only. No secure-compute runtime or task marketplace is implemented.

## Task descriptor
Each task must declare version, task ID, input ownership, encrypted input references, algorithm/profile, execution model, output disclosure, maximum cost, resource ceiling, timeout, cancellation behavior, verification method, and retention policy.

## Candidate execution models
- MPC: parties jointly compute without disclosing each party's input to the others. State collusion threshold, communication assumptions, and abort behavior.
- Homomorphic encryption: compute selected functions over ciphertext. State supported operations, precision, noise/performance constraints, and output leakage.
- Confidential computing: execute in a hardware-backed enclave/TEE. Verify attestation, firmware measurements, update policy, revocation, side-channel assumptions, and hardware trust dependencies.

No one technique protects all workloads. Do not accept tasks whose threat assumptions or output leakage are unspecified.

## Security controls
Authenticated task manifests, strict versioned schemas, deterministic cost caps, isolated execution, bounded input/output, cancellation, signed receipts, replay protection, attestation verification where relevant, and independent result verification where possible. Treat worker output as untrusted until verified.

## Separation from Core
Compute workers receive no consensus authority. Task execution and external I/O must not block consensus or chain mutation queues. No task may cause a worker to access unrelated user data. On-chain commitments, if ever needed, must be minimal and separately approved.

## Release gates
Workload-specific security analysis, independent implementation review, malicious-worker tests, side-channel assessment, resource benchmarks, data-protection review, and explicit owner approval. No general claim of confidential computation or zero leakage is permitted.