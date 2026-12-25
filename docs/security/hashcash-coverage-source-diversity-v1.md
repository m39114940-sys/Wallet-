# Hashcash coverage and peer source diversity (v1)

Status: implemented on the peer HTTP server in `node/chain-node.js` and the
outbound peer client in `node/tls.js`. It closes the remaining roadmap 1.2
gaps. High-frequency gossip uses connection-session admission with one
single-use 12-bit proof; expensive routes use a fresh proof per request. No
consensus, Genesis, Mainnet economics, block-header or signing path is changed.

## Inbound coverage audit

Every HTTP route on the P2P listener is listed below. "Before" is the state
before this change; "After" is the enforced state.

| Inbound entry point | Family | Hashcash before | Hashcash after | Scope purpose |
| --- | --- | --- | --- | --- |
| TLS handshake and first message | transport | mTLS pinned certificate when TLS is configured; plain HTTP only in tests | unchanged; pinned certificate check happens on `secureConnection` before HTTP bytes | n/a |
| `GET /status` | health | no | no; cheap read-only, rate limited | n/a |
| `GET /identity` | handshake | no | no; advertises the admission protocol and purpose | n/a |
| `GET /challenge` | handshake | no | no; issues a bounded, single-use identity nonce | n/a |
| `POST /admission/challenge` | admission issuer | no | no; cheap, rate limited, issues bounded scoped challenges for allowed purposes only | n/a |
| `POST /hello` | peer introduction / handshake | yes | yes; proof checked before JSON parse, queue and peer-table write | `p2p-hello-v1` |
| `POST /tx` | gossip: SNN tx announce | no | yes; one single-use proof admits that pinned peer identity for gossip sessions (bounded set), then later gossip reuses the session; unproven peers are rejected before queuing/parsing/mempool write | `gossip-tx-v1` |
| `POST /evm-tx` | gossip: EVM tx announce | no | yes; same peer-session admission | `gossip-evm-tx-v1` |
| `POST /block` | gossip: block announce | no | yes; same peer-session admission | `gossip-block-v1` |
| `POST /consensus` | gossip: vote/proposal | no | yes; same peer-session admission | `gossip-consensus-v1` |
| `POST /evidence` | gossip: evidence | no | yes; same peer-session admission | `gossip-evidence-v1` |
| `POST /sync` | chain sync request | no | yes | `chain-sync-v1` |
| `GET /blocks` | chain sync response | no | yes; request target incl. query is bound | `chain-blocks-v1` |
| `POST /rpc` | RPC | no | yes | `rpc-request-v1` |
| `GET /validators`, `GET /peers`, `GET /balance`, `GET /tx-status` | read-only | no | no; cheap read paths, rate limited | n/a |
| `POST /mining/work`, `POST /mining/solution` | peer mining | no | no; requires a pinned peer certificate already bound to a peer identity by `/hello`; not reachable unauthenticated | n/a |
| `GET /mining/status` | mining read | no | no; read-only | n/a |
| External miner HTTPS listener (`/job`, `/solution`) | dedicated miner listener | no | no; separate listener with its own TLS, limits and mining lease admission; not a P2P unauthenticated route | n/a |

The data inventory in `node/p2p-network-paths.js` marks the covered routes as
admission-protected. The route-to-purpose table is `P2P_ADMISSION_ROUTES` in
the same module.

## Proof lifecycle and binding

1. A peer asks `POST /admission/challenge` for an allowed purpose and the
   SHA-256 digest of the exact request bytes. For POST routes the bytes are the
   raw body. For `GET /blocks` the bytes are the raw request target including
   the query string.
2. The node returns a bounded challenge signed with its local admission secret.
   The challenge binds chain ID, purpose, payload digest, issue time, expiry,
   existing 12-bit difficulty and a random single-use challenge nonce.
3. The peer submits the request with `x-snn-admission-challenge` and
   `x-snn-admission-solution`.
4. Before any JSON parsing, handler queueing or storage write, the node
   validates header shape, challenge encoding, payload digest, chain, purpose,
   MAC, expiry and work through the existing Hashcash verifier and admission
   gate. The challenge nonce is then durably consumed in the existing
   `DurableAdmissionReplayLedger`.
5. The route handler runs only after admission succeeds. For POST routes the
   handler reads only bounded raw bytes before the proof check so the proof is
   bound to the exact body; JSON parsing, queueing and storage writes happen
   only after admission. A missing proof header is rejected without reading the
   body. A proof for one purpose cannot be used on another route. A consumed
   proof cannot be reused after a restart because the durable ledger is reopened
   under the node storage lock.

`/hello`, `/rpc`, `/sync` and `GET /blocks` require a fresh single-use proof for
every request. Gossip routes (`/tx`, `/evm-tx`, `/block`, `/consensus`,
`/evidence`) require one valid proof to admit that pinned TLS peer identity for
gossip sessions (bounded to 4096 identities per node). Later gossip from that
peer skips the per-message proof, so one admitted peer can gossip without
paying 12-bit work on every vote. Another pinned peer or a restarted node must
prove again, and the session proof nonce is consumed in the durable ledger
exactly once. Anonymous clients stay per-socket admitted only.

The standalone `peerRequest` client uses a small keep-alive pool so an admitted
peer can serve later gossip with fewer TLS handshakes. It fetches the scoped
challenge, solves it with the existing bounded solver and sends the exact
payload with the proof. For session-admitted gossip and GET routes it tries the
plain request first; a covered node replies `ADMISSION_PROOF_REQUIRED` and the
client retries with the proof. Legacy or embedded test servers answer the plain
request once.

Every route, including `/admission/challenge`, uses the shared request rate
limiter, connection limiter, outstanding-request cap and bounded dispatch queue.

## Admission reason codes

| Code | HTTP | Meaning |
| --- | ---: | --- |
| `ADMISSION_PROOF_REQUIRED` | 400 | Missing or malformed proof headers on a covered path. |
| `ADMISSION_UNAVAILABLE` | 400/503 | Node has no admission secret or durable replay ledger. Fails closed. |
| `ADMISSION_CHALLENGE_INVALID` | 400 | Challenge is malformed, expired, future-dated or has invalid bounds. |
| `ADMISSION_PAYLOAD_MISMATCH` | 400 | Raw request bytes do not match the challenge payload digest. |
| `ADMISSION_SCOPE_MISMATCH` | 400 | Proof was issued for another chain, purpose/path or payload. |
| `ADMISSION_MAC_INVALID` | 400 | Challenge MAC does not verify under this node's secret. |
| `ADMISSION_WORK_INSUFFICIENT` | 400 | Solution does not meet the challenge difficulty. |
| `ADMISSION_REPLAY_DETECTED` | 400 | Challenge nonce was already consumed, including before a restart. |
| `ADMISSION_CHALLENGE_REQUEST_INVALID` | 400 | Challenge request is not the exact two-field JSON shape or purpose is not allowed. |
| `ADMISSION_GATE_*` | 400 | Internal gate/ledger shape failure. Fails closed. |

## Peer source diversity

Peers are grouped by source. IPv4 addresses use their /24, IPv6 addresses use
their first three hextets (/48), and DNS names use the exact hostname. Gossip
candidates also keep the gossip source URL attributed by peer discovery
(#428), so both subnet and gossip-source metadata count.

Limits are always active, validated before Genesis, and validated again in the
`ChainNode` constructor before any storage lock is taken. Unknown keys,
non-integer values, zero, negatives, accessor properties and values above the
hard maximum fail closed with `P2P_SOURCE_CONFIG_INVALID`.

| Setting | Default | Hard maximum | Effect |
| --- | ---: | ---: | --- |
| `maxInboundPeersPerSource` | 8 | 1,000 | Authenticated peers admitted through `/hello` per source bucket. Refusal code: `P2P_SOURCE_INBOUND_LIMIT`. |
| `maxActivePeersPerSource` | 8 | 1,000 | Active peers in the peer book per subnet bucket and per gossip source metadata. Refusal code: `P2P_SOURCE_ACTIVE_LIMIT`. |
| `maxCandidatesPerSource` | 8 | 1,000 | Learned candidates per gossip source URL. Excess entries are skipped, not stored. |
| `maxCandidatesPerSubnet` | 8 | 1,000 | Learned candidates per network/hostname bucket. Excess entries are skipped, not stored. |
| `maxOutboundTargetsPerSource` | 4 | 1,000 | Dial targets selected per rotation from one source bucket. Selection is round-robin across sources so a flood cannot fill the outbound target set. |

The operator config file is a regular, non-symlink JSON file of at most 64 KB.
It is validated before the Genesis file is read:

```json
{ "maxOutboundTargetsPerSource": 4, "maxInboundPeersPerSource": 8 }
```

```bash
node node/cli.js --mode relay --port 8001 \
  --data ./data/node-1 --genesis ./net/genesis.json \
  --identity ./net/node-identity.json --trust ./net/trust.json \
  --p2p-source-config /secure/p2p-source.json
```

Invalid config exits with status 2 and an `invalid P2P source diversity
config` message. Tune values in small steps from a reviewed file, keep them at
or above expected honest peer load, and never set a value to zero as a
"disable" switch. There is no disable switch.

### Honest limit of this control

Source diversity reduces Sybil risk by making one subnet, hostname or gossip
source occupy fewer slots. It does not remove Sybil risk. An attacker with
many distinct subnets, hostnames and gossip sources can still obtain many
slots. It also does not replace TLS pinning, peer identity proof, Hashcash
admission, rate limits, connection caps or operator trust lists.
