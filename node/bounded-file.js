import { readSync } from "node:fs";

// Read from an already-open descriptor without trusting a prior stat() size check.
// A concurrent in-place file growth is detected by reading at most maxBytes + 1.
export function readBoundedFileDescriptor(fd, maxBytes, label = "file") {
  if (!Number.isSafeInteger(fd) || fd < 0 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes >= 0x7fffffff) {
    throw new TypeError("BOUNDED_FILE_READ_ARGUMENT_INVALID");
  }
  const buffer = Buffer.allocUnsafe(maxBytes + 1);
  let bytesRead = 0;
  while (bytesRead < buffer.length) {
    const count = readSync(fd, buffer, bytesRead, buffer.length - bytesRead, null);
    if (count === 0) break;
    bytesRead += count;
  }
  if (bytesRead > maxBytes) {
    throw new Error(`${label} exceeds the size limit`);
  }
  return buffer.subarray(0, bytesRead).toString("utf8");
}
