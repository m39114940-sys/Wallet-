import { createAccount, importSigningKey, signTransfer, toHex } from "../js/signing.js";
import { parseAmount } from "../js/ledger.js";

// Creates a real Ed25519 account, with its signing key imported as the app does.
export async function makeAccount(chainId = "snn-testnet") {
  const account = await createAccount();
  return { ...account, chainId, signingKey: await importSigningKey(account.privateKeyDer) };
}

// Builds a transfer exactly as the app submits it: signed over the integer micro-SNN amount.
export async function signedTransfer(sender, to, amount, nonce) {
  const units = parseAmount(amount).toString();
  const chainId = sender.chainId ?? "snn-testnet";
  const signature = await signTransfer(sender.signingKey, { chainId, from: sender.address, to, units, nonce });
  return { chainId, from: sender.address, to, amount, nonce, publicKey: toHex(sender.publicKey), signature };
}
