// VRF-based validator selection (RFC 9381 ECVRF over Ed25519/SHA-512).
import { vrfProve, vrfVerify, vrfPublicKey } from "../chain/vrf.js";

export function prove(secretKey, alpha) {
  const sk = typeof secretKey === "string" ? secretKey : Buffer.from(secretKey).toString("hex");
  const a = typeof alpha === "string"
    ? (/^[0-9a-fA-F]+$/.test(alpha) && alpha.length % 2 === 0 ? alpha : Buffer.from(alpha, "utf8").toString("hex"))
    : Buffer.from(alpha).toString("hex");
  const proof = vrfProve(sk, a);
  const pk = vrfPublicKey(sk);
  const output = vrfVerify(pk, a, proof);
  return { proof, output };
}

export function verify(publicKey, alpha, proof) {
  const pk = typeof publicKey === "string" ? publicKey : Buffer.from(publicKey).toString("hex");
  const a = typeof alpha === "string"
    ? (/^[0-9a-fA-F]+$/.test(alpha) && alpha.length % 2 === 0 ? alpha : Buffer.from(alpha, "utf8").toString("hex"))
    : Buffer.from(alpha).toString("hex");
  const p = typeof proof === "string" ? proof : Buffer.from(proof).toString("hex");
  const out = vrfVerify(pk, a, p);
  if (out === null) throw new Error("invalid VRF proof");
  return out;
}

export { vrfPublicKey as publicKeyFromSecret };

export function selectValidators({ validators, chainId, epoch, round, seed, count }) {
  if (!Array.isArray(validators) || validators.length === 0) throw new Error("no validators");
  if (typeof chainId !== "string" || chainId.length === 0) throw new Error("missing chain id");
  if (!Number.isInteger(epoch) || epoch < 0) throw new Error("bad epoch");
  if (!Number.isInteger(round) || round < 0) throw new Error("bad round");
  if (typeof seed !== "string" || seed.length === 0) throw new Error("missing seed");
  if (!Number.isInteger(count) || count < 1) throw new Error("bad count");
  const alpha = `${chainId}|${epoch}|${round}|${seed}`;
  const scored = validators.map((v) => {
    if (!v || typeof v.publicKey !== "string" || typeof v.secretKey !== "string") {
      throw new Error("unknown validator key");
    }
    const { proof, output } = prove(v.secretKey, alpha);
    verify(v.publicKey, alpha, proof);
    const score = BigInt("0x" + output.slice(0, 16));
    const stake = BigInt(v.stake ?? 1);
    return { validator: v.publicKey, score, stake, proof, output };
  });
  const expanded = [];
  for (const s of scored) {
    const units = Math.min(Number(s.stake), 100);
    for (let i = 0; i < Math.max(1, units); i++) {
      expanded.push({ ...s, unit: i });
    }
  }
  expanded.sort((a, b) => (a.score < b.score ? -1 : a.score > b.score ? 1 : 0));
  const picked = new Set();
  for (const e of expanded) {
    if (picked.size >= count) break;
    picked.add(e.validator);
  }
  const result = [...picked];
  if (result.length < count) {
    const rest = scored
      .map((s) => s.validator)
      .filter((v) => !picked.has(v))
      .sort();
    for (const v of rest) {
      if (result.length >= count) break;
      result.push(v);
    }
  }
  return result.slice(0, count);
}

export function trySelectValidators(args) {
  try {
    return selectValidators(args);
  } catch {
    return [];
  }
}
