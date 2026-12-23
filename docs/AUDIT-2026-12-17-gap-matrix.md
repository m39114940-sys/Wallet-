# Audit gap matrix (Stage 8 section 24)

## Section 24 - Stage 8 gaps closed

1. VRF-based validator selection: consensus/vrf.js (prove/verify/selectValidators/trySelectValidators), tests/consensus-vrf.test.js, docs/security/vrf-validator-selection.md.
2. Decentralized node discovery: node/dht.js (Kademlia DHT), tests/dht.test.js.
3. Mining open protocol: docs/protocols/mining-v1.md, mining/index.js, mining/browser-core.js, examples/mining-browser.html, tests/mining-sdk.test.js, tests/mining-browser.test.js, docs/mining-devices-test-plan.md.
4. Secure updates TUF: node/tuf-updater.js, docs/security/update-security.md, tests/tuf-updater.test.js.
5. Browser wallet network adapter: node/wallet-network-adapter.js, tests/wallet-network-adapter.test.js, examples/wallet-browser.html.
6. Cleanup loader hack: node/chain-node.js + node/node.js re-export, part files deleted.
