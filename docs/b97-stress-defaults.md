# B97 Stress Guard Defaults (proposed defaults, owner decision)

These values are proposed defaults, not final. The owner must decide.

| Limit | Proposed default |
|---|---|
| maxMessageBytes | 65536 |
| maxMessagesPerPeerPerSec | 50 |
| maxMessagesGlobalPerSec | 5000 |
| maxConnectionsPerIp | 8 |
| maxConnectionsGlobal | 1000 |
| maxChurnPerIpPerSec | 5 |
| eclipseThreshold | 32 |
| cooldownMs | 5000 |

Enforcement is fail-closed: oversized messages are rejected before parsing; per-peer, global, churn, eclipse, replay, and queue limits reject cleanly without crashing.