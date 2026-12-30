# Phone Mining Resource Management (B99)

## Lifecycle
idle -> running -> paused -> resumed -> stopped. Each transition is logged and justified.

## Pause reasons
- thermal high
- low battery (unless charging exempts)
- not charging (optional)
- device busy / CPU load
- app background or doze
- memory pressure
- network unavailable

## Auto-resume
When the pause condition clears, resume after backoff. Backoff grows with repeated pauses and resets after stable running. This prevents pause/resume spin.

## Durable state
Store: jobId, height, currentNonce, sharesSent. Resume continues from the saved nonce. Already-sent shares are not sent or counted again.

## Stale job
If height or jobId changes, discard old work and request a new job. Old shares are not accepted.

## Proposed defaults (owner decision)
- min battery: 0.2 (charging exempts)
- thermal stop: hot
- min free memory: proposed by deployment
- backoff: 100 ms to 5000 ms
- CPU share: proposed by deployment

These are proposed defaults, not final. No consensus, economics, or Mainnet changes. No new currency or reward.