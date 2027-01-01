# المراقبة والصحة (Monitoring)

## endpoints

- `/status` — حالة عقدة (height, peers, mempool).
- `/healthz` — فحص صحة (ok, height, lastBlockAgeSeconds, peerCount, mempoolSize).
- `/metrics` — Prometheus (loopback فقط، Bearer token).

## تشغيل الـendpoint من الـCLI (B125)

``` 
node node/cli.js --port 8001 --data ./data/1 --genesis ./net/genesis.json \
  --validator-key ./net/validator-1.json \
  --metrics-port 9090 --metrics-host 127.0.0.1 \
  --metrics-token-file ./secrets/metrics-token
```

- الـendpoint متوقف إن لم تعطِ المنفذ وملف الـtoken معاً.
- الـtoken: ASCII مطبوع، 16 حرفاً على الأقل، من ملف. لا يُطبع في السجل.
- الاستضافة loopback فقط. السكراب من نفس الجهاز.
- الـport يجب أن يختلف عن `--port` وعن `--wallet-api-port`.

```
curl -H "Authorization: Bearer $(cat ./secrets/metrics-token)" http://127.0.0.1:9090/metrics
```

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
