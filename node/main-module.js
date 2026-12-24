import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Return whether this ESM module is the process entry point.
 * Windows argv paths are native drive-letter paths, not file URLs; compare
 * normalized native paths instead of concatenating a file:// prefix.
 */
export function isMainModule(moduleUrl, argv1 = process.argv[1]) {
  if (typeof moduleUrl !== "string" || typeof argv1 !== "string" || argv1.length === 0) {
    return false;
  }
  let modulePath;
  try {
    modulePath = resolve(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
  const entryPath = resolve(argv1);
  return process.platform === "win32"
    ? modulePath.toLowerCase() === entryPath.toLowerCase()
    : modulePath === entryPath;
}
