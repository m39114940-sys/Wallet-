#!/usr/bin/env node
import { simulateBB84 } from "../node/hsp/bb84-simulator.js";
const res = simulateBB84({ signalCount: 100000, seed: 42, attacker: true });
console.log(JSON.stringify(res, null, 2));
process.exit(res.accepted ? 0 : 1);