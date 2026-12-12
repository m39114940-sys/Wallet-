import { readSync } from "node:fs";
import { TextDecoder } from "node:util";

// Read from an already-open descriptor without trusting a prior stat() size check.
// A concurrent in-place growth is detected by reading at most maxBytes + 1.
// When expectedBytes is supplied, truncation or growth relative to the fstat()
// snapshot is rejected even if the changed file remains below maxBytes.
export function readBoundedFileDescriptor(fd, maxBytes, label = "file", expectedBytes = null) {
  if (!Number.isSafeInteger(fd) || fd < 0 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes >= 0x7fffffff ||
      (expectedBytes !== null && (!Number.isSafeInteger(expectedBytes) ||
        expectedBytes < 0 || expectedBytes > maxBytes))) {
    throw new TypeError("BOUNDED_FILE_READ_ARGUMENT_INVALID");
  }
  const readLimit = expectedBytes ?? maxBytes;
  const buffer = Buffer.allocUnsafe(readLimit + 1);
  let bytesRead = 0;
  while (bytesRead < buffer.length) {
    const count = readSync(fd, buffer, bytesRead, buffer.length - bytesRead, null);
    if (count === 0) break;
    bytesRead += count;
  }
  if (expectedBytes !== null && bytesRead !== expectedBytes) {
    throw new Error(`${label} changed size during read`);
  }
  if (bytesRead > maxBytes) {
    throw new Error(`${label} exceeds the size limit`);
  }
  // Durable safety journals must never accept replacement-character decoding:
  // invalid UTF-8 could otherwise normalize to valid JSON and hide byte corruption.
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead));
}
