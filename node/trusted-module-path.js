import { constants, closeSync, fstatSync, lstatSync, openSync } from "node:fs";
import { resolve, sep } from "node:path";

function fail(label, reason) {
  throw new Error(`${label} ${reason}`);
}

/**
 * Validate that a dynamically imported signer trust module is rooted in a
 * non-writable directory chain. This prevents other local UIDs from replacing
 * the module between the metadata check and Node's file-based import.
 *
 * It does not defend against a malicious process running as the signer UID,
 * root, or a compromised deployment pipeline.
 */
export function assertTrustedModulePath(path, label = "trusted module") {
  if (typeof path !== "string" || path.length === 0 || typeof process.getuid !== "function" ||
      constants.O_NOFOLLOW === undefined) {
    fail(label, "requires a POSIX path and effective UID support");
  }
  const absolute = resolve(path);
  const components = absolute.split(sep).filter(Boolean);
  let current = sep;
  const euid = process.getuid();

  for (let index = 0; index <= components.length; index += 1) {
    if (index > 0) current = current === sep ? current + components[index - 1] : current + sep + components[index - 1];
    let info;
    try { info = lstatSync(current); } catch { fail(label, "path component is unavailable"); }
    if (info.isSymbolicLink()) fail(label, "path must not contain symbolic links");
    const final = index === components.length;
    if (final ? !info.isFile() : !info.isDirectory()) {
      fail(label, final ? "must be a regular file" : "parent components must be directories");
    }
    const stickyRootDirectory = !final && info.uid === 0 && (info.mode & 0o1000) !== 0;
    if ((info.mode & 0o022) !== 0 && !stickyRootDirectory) {
      fail(label, "path components must not be group/world writable");
    }
    if (info.uid !== 0 && info.uid !== euid) fail(label, "path components must be owned by root or the signer UID");
  }

  let fd;
  try {
    const before = lstatSync(absolute);
    fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.uid !== before.uid || (opened.mode & 0o022) !== 0) {
      fail(label, "changed while being opened");
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return absolute;
}
