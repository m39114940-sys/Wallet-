# Security pipeline operations (B132)

Every inbound boundary (HTTP API, P2P, wallet API, mining share) reports its
active protections through `server.securityPipelineReport()` and
`node.securityPipelineReport()` where available.

The fixed order is: size -> rate/quota -> replay/envelope -> signature
(classic Ed25519 and hybrid post-quantum where required) -> peer reputation
-> handler.

Counters include `requests`, `accepted`, `rejected`, `byStage` and `byCode`.
A rejection is also recorded once in the peer reputation ledger when the code
maps to a known offence.
