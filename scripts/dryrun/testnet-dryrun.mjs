#!/usr/bin/env node
import { runTestnetDryRun } from "../../node/dryrun-testnet.js";

const main = async () => {
  try {
    const report = await runTestnetDryRun({ log: (m) => console.log(m) });
    console.log(`dry-run PASS; report hash ${report.reportHash}`);
    process.exit(0);
  } catch (err) {
    console.error(`dry-run FAIL: ${err?.message ?? err}`);
    process.exit(1);
  }
};

main();
