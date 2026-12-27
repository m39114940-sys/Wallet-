import { verifyPqc, signPqc, PQC_PUBLIC_KEY_BYTES, PQC_SIGNATURE_BYTES } from "../js/hybrid-pqc-bridge.js";
import { transferMessage } from "../js/signing.js";

export { signPqc, verifyPqc, PQC_PUBLIC_KEY_BYTES, PQC_SIGNATURE_BYTES };

export function signTransferPqc(secretKey, fields) {
  const message = (fields && fields.chainId) ? transferMessage(fields) : fields;
  return signPqc(secretKey, message);
}

export function verifyTransferPqc(publicKeyHex, fieldsOrMessage, signatureHex) {
  const msg = (fieldsOrMessage instanceof Uint8Array || (typeof Buffer !== "undefined" && Buffer.isBuffer(fieldsOrMessage)))
    ? fieldsOrMessage
    : (fieldsOrMessage && fieldsOrMessage.chainId ? transferMessage(fieldsOrMessage) : fieldsOrMessage);
  return verifyPqc(publicKeyHex, msg, signatureHex);
}
