// Child proposer for the lease wiring crash test. It exits only when killed, so its
// exclusive lease-store lock remains after the simulated abrupt process stop.
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { DurableMiningLeaseStore } from "../../node/mining-lease-store.js";
import { ExternalMinerHttpsTransport } from "../../node/external-miner-https-transport.js";
import { createTlsIdentity } from "../../node/tls.js";

const [ledgerPath, jobPath, readyPath] = process.argv.slice(2);
if (!ledgerPath || !jobPath || !readyPath) process.exit(2);

const job = JSON.parse(readFileSync(jobPath, "utf8"));
const identity = createTlsIdentity("localhost");
const leaseStore = new DurableMiningLeaseStore(ledgerPath);
const transport = new ExternalMinerHttpsTransport({
  tlsOptions: identity,
  leaseStore,
  proposerEpoch: 0,
});
const server = transport.listen({ port: 0, host: "127.0.0.1" });
await once(server, "listening");
void transport.provider(job, { acceptSolution: async () => {} }).catch(() => {});
writeFileSync(readyPath, JSON.stringify({ port: server.address().port, cert: identity.cert }), { mode: 0o600 });
