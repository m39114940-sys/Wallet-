# Android Device Harness (B39)

## Collection

Run on a host with adb and a connected device:

```
node tools/android-device/collect.js --out snapshot.json
node tools/android-device/run.js --input snapshot.json --out result.json
```

Signals: temperature, battery level, charging state, cores, available memory. Missing signals are reported as unavailable (fail safe).

## Pause/resume policy

Mining pauses when thermal state reaches hot/critical or battery is below threshold and not charging. It resumes when conditions recover.

## CI

CI uses synthetic fixtures and `tests/b39-android-device-harness.test.js`. Real device runs are documented here only.
