# SmartNode Unified Fee Protocol v1 — Canonical Specification

**Status:** implementation foundation only; not activated in consensus, Testnet, Genesis, or Mainnet.
**Scope:** one economic model for resource execution across SNN and EVM adapters, with explicit compatibility boundaries.

## 1. Normative model: three inputs

Every execution-fee quote is derived from exactly three economic inputs:

1. **Measured resource use** — deterministic units actually consumed by execution (gas/compute/storage units as explicitly metered by the relevant runtime).
2. **Network congestion** — a deterministic value derived from committed previous-block usage, never from a proposer-supplied price.
3. **User-selected priority** — an optional, signed priority price per resource unit. It may affect ordering only within protocol limits; it never bypasses validation, block limits, or fairness rules.

A transfer that has not entered execution is handled by the separate send-fee rule. Do not charge both a send fee and an execution fee for the same lifecycle stage.

## 2. Canonical equation

All canonical accounting values are denominated in integer micro-SNN:

- `resourceFee = ceil(resourceUnits × basePricePerUnit × (10,000 + congestionBps) / 10,000)`
- `priorityFee = resourceUnits × priorityPricePerUnit`
- `totalFee = clamp(resourceFee + priorityFee, minFee, maxFee)`

`congestionBps` is an integer in [0, 10,000]. The corresponding multiplier is bounded to [1x, 2x]. All arithmetic is integer-only; no floating point is permitted. `maxFee` is the user's signed maximum, while protocol `minFee` and `maxFee` bounds are chain policy.

The reference implementation is `econ/unified-fees.js`. It is pure and deterministic. Its tests are `tests/unified-fees.test.js`.

## 3. Congestion source

`congestionBpsFromUsage({gasUsed, gasTarget})` derives the congestion input from the previous committed block:

`min(10,000, floor(gasUsed × 10,000 / gasTarget))`.

The actual resource meter must replace any proxy based only on transaction count when contract execution is introduced. For the current plain-transfer EVM path, the measured gas is the intrinsic gas actually used; the current code does not yet meter general contract execution.

## 4. Priority and fairness

Priority must be included in the user's signed transaction fields before it can affect consensus. A proposer or validator must never be able to invent or alter it. Priority is an optional tie-breaker/inclusion incentive, not a guarantee of inclusion and not a way to bypass per-transaction or per-block resource caps. Mempool policy must retain bounded fairness so low-priority transactions are not permanently starved.

## 5. Lifecycle and failure accounting

- Rejected before acceptance/queue admission: no execution fee; any anti-spam admission policy must be separately specified and disclosed.
- Accepted but never started: charge only the approved small send fee, and release the rest of the hold.
- Execution started then failed: charge actual measured resource use only; release unused hold.
- Successful execution: charge measured resource use plus the signed priority component.
- Charge exactly once. Settlement must be atomic and replay-safe. Never calculate execution charges from declared gas limit when actual gas used is available.

The exact send-fee amount and whether an admission fee exists remain owner-controlled economic parameters; this specification does not set new monetary constants.

## 6. Asset and denomination boundaries

SNN ledger fees and EVM account fees currently use different integer denominations and different settlement paths. A conversion/settlement adapter must be explicitly specified and tested before the EVM fee can be routed into SNN validator/treasury accounting. Until then, do not claim that EVM fees use the SNN 90/5/5 split. The current EVM implementation burns the base-fee component; the current documentation/code must be kept explicit about treatment of the priority component.

## 7. Current implementation compatibility matrix

| Path | Current behavior | Required migration |
|---|---|---|
| SNN v1.1 send fee | congestion-adjusted within configured send-fee bounds | retain as send/admission fee only; do not call it the execution fee |
| SNN execution fee | fixed price per 100 declared resource units | route actual metered use through the canonical equation after signed priority and fee caps exist |
| EVM type 0 | fixed Testnet gas price | legacy compatibility only; define a safe deprecation/migration window |
| EVM type 1 | fixed Testnet gas price | legacy compatibility only; define a safe deprecation/migration window |
| EVM type 2 | parent-derived dynamic base fee plus signed priority cap | adapt its fee calculation to the canonical equation/denomination without changing historical block validity |
| EVM contracts | not currently supported by the transfer-only execution path | add deterministic opcode/storage metering before charging contract execution |

## 8. Consensus and migration safety

- Do not change historical block interpretation.
- Do not silently change fee rules for an existing chain.
- Activate a new fee version only through a separately approved Testnet activation/version boundary.
- Do not modify Genesis or Mainnet economics as part of this document.
- All nodes must derive congestion from the same committed parent data.
- Any parameter update must have a delayed activation height and bounded min/max values.
- A mismatch in fee version, denomination, resource meter, or computed fee must reject the block deterministically.

## 9. Explicit unresolved owner decisions

This specification deliberately does not invent:
- base price per resource unit;
- send-fee amount and maximum;
- priority price cap;
- minimum/maximum execution fee;
- EVM-to-SNN fee conversion and validator/treasury settlement;
- activation height and legacy-transaction retirement policy;
- whether and how community governance can adjust bounded parameters.

These decisions must be approved before consensus integration. Until then this module is a tested calculation primitive, not an active fee policy.
