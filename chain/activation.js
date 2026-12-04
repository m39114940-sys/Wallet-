// Activation heights for consensus rules. A rule changes behaviour only from its activation height onward,
// and only if the chain configuration names it. Rules that are not named are inactive, so adding this module
// changes nothing on existing chains, including the current Testnet.
//
// Every rule that can ever be activated must be listed in KNOWN_RULES. Adding a rule is a code change that
// goes through review, and it is never switched on by configuration alone.

export class ActivationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ActivationError";
    this.code = code;
  }
}

// No consensus rule is registered yet. Each entry is added together with the code that implements it.
export const KNOWN_RULES = Object.freeze([]);

// Validates an activations object from the chain configuration: known rule ids only, integer heights >= 0.
export function validateActivations(activations, knownRules = KNOWN_RULES) {
  if (activations === undefined) return {};
  if (activations === null || typeof activations !== "object" || Array.isArray(activations)) {
    throw new ActivationError("BAD_ACTIVATIONS", "حقل التفعيل يجب أن يكون كائناً.");
  }
  for (const [rule, height] of Object.entries(activations)) {
    if (!knownRules.includes(rule)) {
      throw new ActivationError("UNKNOWN_RULE", `قاعدة غير معروفة: ${rule}.`);
    }
    if (!Number.isSafeInteger(height) || height < 0) {
      throw new ActivationError("BAD_HEIGHT", `ارتفاع تفعيل ${rule} يجب أن يكون عدداً صحيحاً غير سالب.`);
    }
  }
  return { ...activations };
}

// True when the rule is named in the configuration and the block height has reached its activation height.
export function isActive(config, rule, height, knownRules = KNOWN_RULES) {
  if (!knownRules.includes(rule)) {
    throw new ActivationError("UNKNOWN_RULE", `قاعدة غير معروفة: ${rule}.`);
  }
  const activations = config?.activations;
  if (activations === undefined || activations === null) return false;
  const at = activations[rule];
  if (at === undefined) return false;
  return height >= at;
}
