// Canonical binary envelope codec for the isolated Witness command protocol.
// This module deliberately does not parse command bodies or authorize commands:
// those schemas and authority rules must be frozen before state-machine use.

const MAGIC = Buffer.from("SNN-WITNESS", "ascii");
const VERSION = 1;
const MAX_COMMAND_BYTES = 16 * 1024;
const MIN_HEADER_BYTES = MAGIC.length + 2 + 1 + 4 + 4;
const CHAIN_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const COMMAND_TAGS = new Set([1, 2, 3, 4, 5, 6, 7]);

function invalid(message) {
  const error = new TypeError(message);
  error.code = "WITNESS_COMMAND_NON_CANONICAL";
  throw error;
}

function asBytes(value, field) {
  if (!(Buffer.isBuffer(value) || value instanceof Uint8Array)) {
    invalid(`${field} must be bytes`);
  }
  return Buffer.from(value);
}

function validateFields({ version, commandTag, chainId, body }) {
  if (version !== VERSION) invalid("unsupported witness protocol version");
  if (!Number.isInteger(commandTag) || !COMMAND_TAGS.has(commandTag)) {
    invalid("unknown witness command tag");
  }
  if (typeof chainId !== "string" || !CHAIN_ID.test(chainId)) {
    invalid("invalid witness chain ID");
  }
  const bodyBytes = asBytes(body, "body");
  return { bodyBytes, chainBytes: Buffer.from(chainId, "ascii") };
}

export function encodeWitnessCommandEnvelope({
  version = VERSION, commandTag, chainId, body,
}) {
  const { bodyBytes, chainBytes } = validateFields({
    version, commandTag, chainId, body,
  });
  const total = MIN_HEADER_BYTES + chainBytes.length + bodyBytes.length;
  if (total > MAX_COMMAND_BYTES) invalid("witness command exceeds 16 KiB");
  const output = Buffer.alloc(total);
  let offset = 0;
  MAGIC.copy(output, offset); offset += MAGIC.length;
  output.writeUInt16BE(version, offset); offset += 2;
  output.writeUInt8(commandTag, offset); offset += 1;
  output.writeUInt32BE(chainBytes.length, offset); offset += 4;
  chainBytes.copy(output, offset); offset += chainBytes.length;
  output.writeUInt32BE(bodyBytes.length, offset); offset += 4;
  bodyBytes.copy(output, offset);
  return output;
}

export function decodeWitnessCommandEnvelope(input) {
  const bytes = asBytes(input, "envelope");
  if (bytes.length > MAX_COMMAND_BYTES) invalid("witness command exceeds 16 KiB");
  if (bytes.length < MIN_HEADER_BYTES) invalid("truncated witness command envelope");

  let offset = 0;
  if (!bytes.subarray(0, MAGIC.length).equals(MAGIC)) {
    invalid("invalid witness command magic");
  }
  offset += MAGIC.length;
  const version = bytes.readUInt16BE(offset); offset += 2;
  const commandTag = bytes.readUInt8(offset); offset += 1;
  const chainLength = bytes.readUInt32BE(offset); offset += 4;
  if (chainLength < 1 || chainLength > 128 ||
      offset + chainLength + 4 > bytes.length) {
    invalid("invalid witness chain ID length");
  }
  const chainBytes = bytes.subarray(offset, offset + chainLength);
  offset += chainLength;
  const chainId = chainBytes.toString("ascii");
  if (!CHAIN_ID.test(chainId) ||
      !Buffer.from(chainId, "ascii").equals(chainBytes)) {
    invalid("non-canonical witness chain ID");
  }
  const bodyLength = bytes.readUInt32BE(offset); offset += 4;
  if (bodyLength !== bytes.length - offset) {
    invalid("truncated body or trailing bytes in witness command");
  }
  const body = Buffer.from(bytes.subarray(offset));
  const validated = validateFields({ version, commandTag, chainId, body });
  // Re-encoding is a final canonicality check and protects future format changes.
  const canonical = encodeWitnessCommandEnvelope({
    version, commandTag, chainId, body: validated.bodyBytes,
  });
  if (!canonical.equals(bytes)) invalid("non-canonical witness command envelope");
  return Object.freeze({ version, commandTag, chainId, body });
}

export const WITNESS_COMMAND_PROTOCOL = Object.freeze({
  version: VERSION,
  maxCommandBytes: MAX_COMMAND_BYTES,
  commandTags: Object.freeze({
    ENROLL: 1, ADVANCE: 2, TRANSFER: 3, REVOKE: 4, RECOVER: 5, CHALLENGE: 6, RECONCILE: 7,
  }),
});
