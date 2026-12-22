# SNN transaction status API

## Endpoint

`GET /tx-status?txId=<sha256>`

The endpoint reports what the **local node** currently knows about an SNN transaction. It is not a network-wide lookup, peer acknowledgement, durable pending-transaction promise, or consensus-finality proof.

The `txId` must be the canonical SNN transaction identifier: 64 lowercase hexadecimal characters (SHA-256). Malformed identifiers return HTTP 400 with code `BAD_TX_ID`.

## Responses

### Committed on this node's current chain

```json
{
  "txId": "<64 lowercase hex characters>",
  "status": "COMMITTED",
  "scope": "local-chain",
  "height": 123,
  "blockHash": "<block hash>"
}
```

This means the transaction is present in a block on the local node's currently indexed chain. A later chain reorganization can remove it; clients must not interpret this field alone as irreversible finality.

### Pending in this node's in-memory mempool

```json
{
  "txId": "<64 lowercase hex characters>",
  "status": "PENDING_LOCAL",
  "scope": "local-node",
  "durable": false,
  "finality": false
}
```

Pending state is local and volatile. It is not a guarantee that the transaction has been relayed, retained across restart, or included in a block.

### Not found locally

```json
{
  "txId": "<64 lowercase hex characters>",
  "status": "NOT_FOUND",
  "scope": "local-node",
  "finality": false
}
```

This is deliberately non-conclusive. The transaction may be known to another peer, may have been evicted, or may never have reached this node.

## Error and availability behavior

- Invalid or missing `txId`: HTTP 400, code `BAD_TX_ID`.
- Local storage fault: HTTP 503; the node fails closed rather than serving status from uncertain storage.
- Other unexpected server failures: HTTP 500.

## Explicit limitations

This API currently exposes only `COMMITTED`, `PENDING_LOCAL`, and `NOT_FOUND`. It does not yet retain a historical lifecycle for `REJECTED`, `EVICTED`, `EXPIRED`, `INVALIDATED`, or `REORGED`; it does not query peers; and it does not provide a transaction-proof endpoint. EVM transaction status remains exposed through the EVM receipt/RPC surface, not this SNN endpoint.

Wallets should label these states as local observations and must not display `PENDING_LOCAL` or `NOT_FOUND` as network-wide facts.
