# Real Device Test Plan — Android Mining

This plan closes the open item for real device validation. Any person can run it.

## Devices
Use four phones:
- Android 9, 2 GB RAM
- Android 9 or newer, 4 GB RAM
- Android 9 or newer, 6 GB RAM
- One extra phone of any size for the network-drop test

## Before you start
1. Charge every phone to 100%.
2. Install the mining app build under test.
3. Note the app version, commit hash, and phone model.
4. Put the phone on a stable Wi-Fi network.
5. Open the app and confirm it shows the miner id.

## Test A — cold start and eligibility
1. Open the app.
2. Start mining.
3. Record whether mining starts.
4. Record CPU use, memory use, battery %, and temperature after 5 minutes.
5. Repeat on each phone.

## Test B — thermal stop
1. Start mining.
2. Put the phone in a warm place or run a CPU load app.
3. Wait until the phone reports a hot thermal state.
4. Record the time mining stops and the stop code shown.
5. Let the phone cool.
6. Record the time mining resumes.

## Test C — low battery
1. Start mining with the phone unplugged.
2. Let the battery fall below 20%.
3. Record whether mining stops.
4. Plug in the charger.
5. Record whether mining resumes.

## Test D — weak device reduction
1. On the 2 GB phone, start mining.
2. Record the worker count shown.
3. Compare it with the 4 GB and 6 GB phones.
4. The 2 GB phone must use fewer workers.

## Test E — pause and resume
1. Start mining.
2. Turn on airplane mode for 30 seconds.
3. Turn it off.
4. Record whether mining resumes at the same job and nonce.
5. Confirm no duplicate share and no gap in the nonce range.

## Test F — network drop for 10 seconds
1. Start mining.
2. Block the network for 10 seconds.
3. Restore the network.
4. Record recovery time and the final share count.

## What to record
For each phone and each test, record:
- phone model and Android version
- RAM size
- app version and commit hash
- start time and end time
- worker count
- shares sent and accepted
- stop codes seen
- CPU, memory, battery, and temperature readings
- screenshots of the mining screen and any error

## Pass criteria
- Mining starts on all four phones.
- Thermal stop works on all phones.
- Low-battery stop works unless charging.
- The 2 GB phone uses fewer workers.
- Pause and resume keep the same job and nonce range.
- No duplicate share and no lost accepted share.
