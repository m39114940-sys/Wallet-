// Example: build a third-party miner using the open mining framework.
import { generateMinerKey, exportIdentity } from "../mining/identity.js";
import { PeerPool } from "../mining/peer-pool.js";
import { MiningSession } from "../mining/session.js";
import { createResourceGuard } from "../mining/resource-guard.js";

const identity = await generateMinerKey();
console.log("minerId:", identity.minerId);

const peers = (process.env.PEERS || "").split(",").filter(Boolean);
const pool = new PeerPool({ peers, chainId: process.env.CHAIN_ID || "snn-testnet" });
const guard = createResourceGuard({ production: false, maxWorkers: 1 });
const session = new MiningSession({
  identity,
  peerPool: pool,
  resourceGuard: guard,
  submitShare: async (share) => ({ ok: true, share }),
});

const share = await session.runOnce().catch(() => null);
console.log("share:", share);
console.log("key:", JSON.stringify(exportIdentity(identity)));
