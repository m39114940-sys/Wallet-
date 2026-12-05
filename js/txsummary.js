// Builds the text a user reads before signing a transfer. Pure: no DOM, no network, no signing.
// It states exactly what will be signed, including the full recipient address and the exact amount, and it
// says plainly when the signature does not yet bind the chain id.

import { formatAmount, isValidAddress } from "./ledger.js";

// Current state of the signature: js/signing.js does not include the chain id in a transfer message.
// Until that changes, the summary must say so, so a user does not assume protection the wallet lacks.
export const SIGNATURE_BINDS_CHAIN_ID = false;

export function buildTransferSummary({ from, to, units, balance, networkName }) {
  if (!isValidAddress(from)) throw new Error("عنوان المرسل غير صالح.");
  if (!isValidAddress(to)) throw new Error("عنوان المستلم غير صالح.");
  if (typeof units !== "bigint" || units <= 0n) throw new Error("المبلغ يجب أن يكون أكبر من صفر.");
  if (typeof balance !== "bigint" || balance < 0n) throw new Error("الرصيد غير صالح.");
  if (typeof networkName !== "string" || networkName.trim() === "") throw new Error("اسم الشبكة مطلوب.");

  const warnings = [];
  if (units > balance) warnings.push("المبلغ أكبر من الرصيد.");
  if (!SIGNATURE_BINDS_CHAIN_ID) {
    warnings.push("هذا التوقيع لا يربط التحويل بمعرّف الشبكة بعد، فلا يُمنع إعادة تشغيله على شبكة أخرى.");
  }

  const lines = [
    `المرسل: ${from}`,
    `المستلم: ${to}`,
    `المبلغ: ${formatAmount(units)} SNN`,
    `الرصيد بعد التحويل: ${formatAmount(units > balance ? 0n : balance - units)} SNN`,
    `الشبكة: ${networkName}`,
  ];

  return { lines, warnings, text: [...lines, ...warnings].join("\n") };
}
