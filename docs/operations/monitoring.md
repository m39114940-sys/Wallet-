# المراقبة والصحة (Monitoring)

## endpoints

- `/status` — حالة عقدة (height, peers, mempool).
- `/healthz` — فحص صحة (ok, height, lastBlockAgeSeconds, peerCount, mempoolSize).
- `/metrics` — Prometheus (loopback فقط، Bearer token).

## metrics أساسية

- `snn_block_height`
- `snn_last_block_age_seconds`
- `snn_peer_count`
- `snn_mempool_transactions`
- `snn_health_ok`

## قواعد تنبيه مقترحة

- last_block_age_seconds > 300 → تحذير.
- peer_count < 3 → تحذير.
- health_ok == 0 → حرج.
- mempool_transactions > 1000 → تحذير.
