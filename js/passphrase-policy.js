// Shared passphrase/password policy for the wallet and node crypto layers.
// Single source of truth for minimum and maximum lengths and the validity check.
// Validation applies on creation and rekey only, never on decrypt of an old file.

export const MIN_PASSPHRASE_LENGTH = 10;
export const MAX_PASSPHRASE_LENGTH = 256;

// Aliases for code that speaks of passwords rather than passphrases.
export const MIN_PASSWORD_LENGTH = MIN_PASSPHRASE_LENGTH;
export const MAX_PASSWORD_LENGTH = MAX_PASSPHRASE_LENGTH;

export function validatePassphrase(passphrase) {
  return (
    typeof passphrase === "string" &&
    passphrase.length >= MIN_PASSPHRASE_LENGTH &&
    passphrase.length <= MAX_PASSPHRASE_LENGTH
  );
}

export const isValidPassphrase = validatePassphrase;
export const isPassphraseValid = validatePassphrase;

export function checkPassphrase(passphrase) {
  if (typeof passphrase !== "string") {
    const err = new Error("Passphrase must be a string.");
    err.code = "PASSPHRASE_INVALID";
    throw err;
  }
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    const err = new Error("Passphrase is too short.");
    err.code = "PASSPHRASE_TOO_SHORT";
    throw err;
  }
  if (passphrase.length > MAX_PASSPHRASE_LENGTH) {
    const err = new Error("Passphrase is too long.");
    err.code = "PASSPHRASE_TOO_LONG";
    throw err;
  }
  return true;
}

export const assertPassphrase = checkPassphrase;
export const validatePassword = validatePassphrase;
export const checkPassword = checkPassphrase;
export const isPasswordValid = validatePassphrase;

export default {
  MIN_PASSPHRASE_LENGTH,
  MAX_PASSPHRASE_LENGTH,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
  validatePassphrase,
  isValidPassphrase,
  isPassphraseValid,
  checkPassphrase,
  assertPassphrase,
  validatePassword,
  checkPassword,
  isPasswordValid,
};