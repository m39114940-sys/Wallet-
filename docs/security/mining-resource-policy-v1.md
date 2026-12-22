# Local mining resource policy v1

Status: opt-in eligibility primitive; not wired into consensus, peer admission, or a production worker scheduler.

## Initial conservative policy

| Device class | Minimum total RAM | Minimum available RAM | Free storage | CPU cores | Additional conditions | CPU duty cap |
|---|---:|---:|---:|---:|---|---:|
| Phone | 4 GB | 1 GB | 512 MB | 4 | Android/iOS; foreground; explicit opt-in and OS permission; known cool/normal thermal state; battery >=60% or charging | 10% |
| Desktop | 8 GB | 2 GB | 1 GB | 4 | Linux/Windows/macOS; explicit opt-in and OS permission; known cool/normal thermal state | 35% |
| Server | 8 GB | 2 GB | 1 GB | 4 | Linux/Windows/macOS; explicit opt-in and OS permission; known cool/normal thermal state | 50% |

A 2 GB phone remains an observer/relay and is not eligible for mining under this initial policy. Unknown thermal state fails closed. If a platform cannot report a required value or permission state, mining remains disabled. Thresholds are starting limits, not device certification.

## Runtime contract

- Re-evaluate local telemetry continuously and stop immediately when a required condition fails.
- The worker supervisor, not this pure policy function, must enforce duty-cycle throttling and stop signals.
- Never accept a peer-supplied profile as local telemetry.
- A worker must run in a separate process/permission boundary with no wallet, validator, Witness, or release-signing key access.
- Mining participation never upgrades peer trust or grants consensus authority.
- This module does not prove Android/iOS/desktop/server compatibility and is not integrated into the worker lifecycle.

## Next gates

1. Implement platform telemetry adapters for Android, iOS, Windows, macOS and Linux.
2. Enforce throttling, storage ceilings, cancellation and OS permission revocation in the worker supervisor.
3. Measure thermal/battery/memory behavior on physical devices, including low-memory Android.
4. Verify worker isolation from wallet and signer secrets.
5. Integrate authenticated P2P work distribution only after the receive/dispatch path is complete.
