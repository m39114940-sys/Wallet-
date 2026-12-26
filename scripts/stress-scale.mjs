import { runStressScale } from "../node/stress-scale.js";

const full = process.argv.includes("--full") || process.env.STRESS_FULL === "1";
const sizes = full ? [2, 10, 50, 100] : [2, 10, 50];
const result = await runStressScale({ sizes, full: full });
console.log(JSON.stringify(result, null, 2));
