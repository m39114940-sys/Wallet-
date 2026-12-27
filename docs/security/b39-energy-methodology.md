# Energy Measurement Methodology (B39)

## Method

`tools/energy-probe.js` uses `node/mining-energy.js` (`CpuTimeMeter`, `PowerModel`, `MiningEnergyAccountant`) to measure CPU time per share and convert to Joules using a configurable power model.

## Sources

- Host: `process.cpuUsage()` (measured CPU time).
- Android: `dumpsys batterystats` (optional; reported unavailable when missing).
- Power model: watts per active core (configurable, default estimated).

## Limits

- Power model values are estimates unless calibrated.
- Battery counters may be unavailable on some devices.
- Results are instrumentation only; they do not change rewards.
