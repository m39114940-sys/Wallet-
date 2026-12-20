# Local mining resource policy v1

Status: opt-in eligibility primitive; not wired into consensus, peer admission, or a production worker scheduler.

## Purpose

Provide a conservative local gate for phone, desktop, and server mining workers. Device telemetry is untrusted input and only controls local resource use. It never establishes node identity, trust, validator eligibility, Witness eligibility, voting weight, or mining reward entitlement.

## Initial policy

| Device class | Minimum total RAM | Minimum available RAM | CPU cores | Conditions | CPU duty cap |
|---|---:|---:|---:|---|---:|
| Phone | 4 GB | 1 GB | 4 | Foreground only; explicit opt-in; known cool/normal thermal state; battery >=60% or charging | 10% |
| Desktop | 8 GB | 2 GB | 4 | Explicit opt-in; known cool/normal thermal state | 35% |
| Server | 8 GB | 2 GB | 4 | Explicit opt-in; known cool/normal thermal state | 50% |

A 2 GB phone remains an observer/relay and is not eligible for mining under this initial policy. Unknown thermal state fails closed. Thresholds are conservative starting limits and must be benchmarked on supported devices before being relaxed.

## Runtime contract

- Re-evaluate local telemetry periodically and immediately stop on loss of eligibility.
- The scheduler must enforce CPU duty limits; this module only returns a policy decision.
- Never accept a peer-supplied profile as local telemetry.
- A mining worker runs in a separate process/permission boundary and receives no wallet, validator, Witness, or release-signing key material.
- Mining participation never upgrades peer trust or grants consensus authority.
- Battery, thermal, OS permission, foreground/background, memory pressure, and storage constraints must be checked by platform adapters. If an adapter cannot measure a required value, it reports unknown and mining remains disabled.
- The current module is not integrated into a worker lifecycle and does not prove real device compatibility.

## Next gates

1. Add platform adapters for Android, iOS, Windows, macOS, Linux and ARM64.
2. Enforce duty-cycle throttling and stop signals in the worker supervisor.
3. Measure thermal/battery/memory behavior on physical devices.
4. Verify worker process isolation from wallet and signer secrets.
5. Add P2P work distribution only after authenticated gossip receive/dispatch is complete.
