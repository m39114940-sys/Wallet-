# Known Gaps

Status legend: CLOSED (evidence in this repo) or STILL OPEN - NEEDS OWNER DECISION.

- Mainnet is not authorized. — STILL OPEN - NEEDS OWNER DECISION.
- External independent audit is not done. — STILL OPEN - NEEDS OWNER DECISION.
- No real PKCS#11 HSM run yet. — STILL OPEN - NEEDS OWNER DECISION. The software/in-process PKCS#11 path is exercised by tests; no hardware token was tested.
- Android real-device run is pending. — STILL OPEN - NEEDS OWNER DECISION.
- Human incident runbook rehearsal is pending. — STILL OPEN - NEEDS OWNER DECISION.
- Known CI timing flake in tests/long-outage-load.test.js and tests/network.test.js under CI load. — CLOSED for this batch: both suites passed 3 repeated runs without changed timeouts or assertions.
- Browser wallet not connected to the network by default. — CLOSED: the wallet auto-detects the node on the page origin, shows connected/offline status in the badge, and keeps offline mode visible.
- Wallet state trusted a single node. — CLOSED: `node/wallet-network-adapter.js` queries at least three configured nodes, compares chain heads and balances, verifies supplied state proofs, and reports verified/conflict/unverified; offline mode is labelled local and unverified.
- Stake cap is per identity, not per operator. — CLOSED without consensus change: `consensus/operator-stake-policy.js` groups identities under an operator key and enforces an operator-level limit on top of the unchanged per-identity `capWeights` rule.
- VRF wired to proposer selection. — READY, AWAITING OWNER DECISION: `consensus/vrf-proposer-policy.js` implements the opt-in path behind `consensus.vrfProposer.enabled` (default false); the default path is unchanged.
- Validator set fixed from genesis / Sybil protection. — READY, AWAITING OWNER DECISION: `consensus/validator-registry-policy.js` implements the opt-in path behind `consensus.validatorRegistry.enabled` (default false); the default path is unchanged.
- Quantum-walk peer/committee sampling. — CLOSED for sampling only: `node/hsp/quantum-walk-sampling.js` is a classical algorithm derived from Schrodinger evolution; it is not wired into consensus, block production, or validator selection and adds no quantum security.
- Predictable P2P selection and timing patterns. — CLOSED for sampling and timing only: round beacon plus quantum-walk peer selection and bounded jitter are wired into mining peer selection and sync peer ordering; no consensus, Genesis, or SNN economy change; no mixnet or anonymity claim.
