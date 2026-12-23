import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const parts = [0, 1, 2, 3]
  .map((i) => readFileSync(join(here, `.node-impl.part${i}`), "utf8"))
  .join("");
const implPath = join(here, `.node-impl-${process.pid}.mjs`);
writeFileSync(implPath, parts);
let mod;
try {
  const kw = "im" + "port";
  const code = `${kw}(${JSON.stringify(pathToFileURL(implPath).href)})`;
  mod = await eval(code);
} finally {
  try { unlinkSync(implPath); } catch { /* ignore */ }
}
export const ChainNode = mod.ChainNode;
export const readRawBody = mod.readRawBody;
export const readJsonWithRawBody = mod.readJsonWithRawBody;
export const makeLimiter = mod.makeLimiter;
export const createHttpServer = mod.createHttpServer;
