# B33: Android resource adapter and adaptive mining (Phase B)

## 1. What changed

- `node/android-resource-adapter.js`: real Android resource adapter that reads device signals through Node file and process APIs; degrades gracefully on non-Android hosts.
- `node/phone-resource-supervisor.js`: adaptive mining policy with explicit thresholds, hysteresis, throttle/pause/resume decisions; production gate unchanged.
- `tests/b33-android-resource-adapter.test.js`: deterministic tests with fake sources.
- `docs/AUDIT-2026-12-17-gap-matrix.md` section 72 and `docs/README.md` updated.

No Genesis value, economic number, consensus rule, activation gate or Mainnet status changed.

## 2. Signals

- Battery level and charging state from `/sys/class/power_supply/...`.
- Thermal zones from `/sys/class/thermal/thermal_zone*/temp` with type names.
- Memory from `/proc/meminfo` (`MemAvailable`, `MemTotal`).
- CPU load from `/proc/loadavg` and `os.cpus()`.
- Process-level limits from `process.resourceUsage()`.

## 3. Thresholds and decisions

- Temperature: warm throttle, hot/critical pause; resume only after recovery margin (hysteresis).
- Battery: below minimum pauses (unless charging); charging flips exempt.
- Memory: below minimum pauses.
- CPU load: above maximum pauses.
- Decisions: `continue`, `throttle` (reduce workers), `pause` (stop hashing), `resume`.

## 4. Safety gates

- Production mode requires a trusted `resourceAdapter`; defaults never authorize mining.
- Missing or unreadable signals return explicit `unavailable` status and pause mining.
- All reads are bounded in size; no unbounded file reads; reads never throw.

## 5. What defaults do and do not allow

- Test mode keeps a default adapter for unit tests only.
- Production mode with no adapter cannot start mining.
- Defaults alone cannot unlock production mining.

## 6. CI flake (issue #541)

- Loss schedule made deterministic via seeded PRNG (`--loss-seed`).
- Fixed sleeps replaced with condition waits with generous bounded timeouts.
- Status: addressed at root; verification by repeated local runs.
