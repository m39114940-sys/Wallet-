// Builds the text a user reads before signing a transfer. Pure: no DOM, no network, no signing.
import { formatAmount, isValidAddress } from "./ledger.js";

// signing.js includes chainId in transferMessage() under the SNN-TX-v2 domain.
export const SIGNATURE_BINDS_CHAIN_ID = true;

export function buildTransferSummary({ from, to, units, balance, networkName, fee = 0n }) {
  if (!isValidAddress(from)) throw new Error("عنوان المرسل غير صالح.");
  if (!isValidAddress(to)) throw new Error("عنوان المستلم غير صالح.");
  if (typeof units !== "bigint" || units <= 0n) throw new Error("المبلغ يجب أن يكون أكبر من صفر.");
  if (typeof balance !== "bigint" || balance < 0n) throw new Error("الرصيد غير صالح.");
  if (typeof networkName !== "string" || networkName.trim() === "") throw new Error("اسم الشبكة مطلوب.");
  if (typeof fee !== "bigint" || fee < 0n) throw new Error("رسوم الشبكة غير صالحة.");

  const total = units + fee;
  const warnings = [];
  if (total > balance) warnings.push(fee > 0n ? "المبلغ مع الرسوم أكبر من الرصيد." : "المبلغ أكبر من الرصيد.");

  const lines = [
    `المرسل: ${from}`,
    `المستلم: ${to}`,
    `المبلغ: ${formatAmount(units)} SNN`,
    ...(fee > 0n ? [`رسوم الشبكة: ${formatAmount(fee)} SNN`, `الإجمالي: ${formatAmount(total)} SNN`] : []),
    `الرصيد بعد التحويل: ${formatAmount(total > balance ? 0n : balance - total)} SNN`,
    `الشبكة: ${networkName}`,
    "التوقيع يربط التحويل بمعرّف الشبكة.",
  ];

  return { lines, warnings, text: [...lines, ...warnings].join("\n") };
}
