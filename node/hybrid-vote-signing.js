import { verifyPqc, signPqc, PQC_PUBLIC_KEY_BYTES, PQC_SIGNATURE_BYTES } from "../js/hybrid-pqc-bridge.js";
export { verifyPqc, signPqc, PQC_PUBLIC_KEY_BYTES, PQC_SIGNATURE_BYTES };
export function signVotePqc(secretKey, message) { return signPqc(secretKey, message); }
export function verifyVotePqc(publicKeyHex, message, signatureHex) { return verifyPqc(publicKeyHex, message, signatureHex); }
