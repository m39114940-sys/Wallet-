// Exhaustive finite-state fault model for the approved 4+4, separate 3-of-4 Witness design.
// Enumerates every assignment of each independent control domain to three states.
// Shared control domains correlate multiple authorities, exposing risks hidden by distinct keys.
const STATES = Object.freeze(["HONEST_ONLINE", "HONEST_OFFLINE", "BYZANTINE"]);
const ID = /^[A-Za-z0-9._:-]{1,128}$/;

function validateGroup(group, label, ids) {
  if (!Array.isArray(group) || group.length !== 4) {
    throw new TypeError("WITNESS_FAULT_MODEL_" + label + "_MUST_HAVE_FOUR_AUTHORITIES");
  }
  for (const authority of group) {
    if (!authority || typeof authority !== "object" ||
        !ID.test(authority.authorityId ?? "") ||
        !ID.test(authority.controlDomainId ?? "") ||
        ids.has(authority.authorityId)) {
      throw new TypeError("WITNESS_FAULT_MODEL_AUTHORITY_INVALID_OR_DUPLICATED");
    }
    ids.add(authority.authorityId);
  }
}

function summarize(group, stateByDomain) {
  let honestOnline = 0;
  let byzantine = 0;
  let honestOffline = 0;
  for (const authority of group) {
    const state = stateByDomain[authority.controlDomainId];
    if (state === "HONEST_ONLINE") honestOnline++;
    else if (state === "BYZANTINE") byzantine++;
    else honestOffline++;
  }
  return { honestOnline, honestOffline, byzantine };
}

/**
 * Enumerate all 3^D domain-fault assignments (D <= 8 for two groups of four).
 * Malicious authorization requires >=3 Byzantine authorities in BOTH groups.
 * Honest liveness requires >=3 honest-online authorities in BOTH groups.
 *
 * These predicates are not mutually exclusive: every forgeable scenario is also
 * unavailable under the conservative honest-online liveness definition. Keep
 * their intersection explicit and compute safe-and-live scenarios by predicate,
 * never by subtracting overlapping totals.
 */
export function enumerateWitnessFaultScenarios({ fixedAuthorities, networkAuthorities }) {
  const ids = new Set();
  validateGroup(fixedAuthorities, "FIXED", ids);
  validateGroup(networkAuthorities, "NETWORK", ids);
  const all = [...fixedAuthorities, ...networkAuthorities];
  const domains = [...new Set(all.map((authority) => authority.controlDomainId))].sort();
  if (domains.length < 1 || domains.length > 8) {
    throw new RangeError("WITNESS_FAULT_MODEL_DOMAIN_COUNT_OUT_OF_RANGE");
  }

  const scenarios = [];
  const stateByDomain = Object.create(null);
  function visit(index) {
    if (index === domains.length) {
      const fixed = summarize(fixedAuthorities, stateByDomain);
      const network = summarize(networkAuthorities, stateByDomain);
      const canForgeAuthorization = fixed.byzantine >= 3 && network.byzantine >= 3;
      const honestQuorumAvailable = fixed.honestOnline >= 3 && network.honestOnline >= 3;
      scenarios.push(Object.freeze({
        domainStates: Object.freeze({ ...stateByDomain }),
        fixed: Object.freeze(fixed),
        network: Object.freeze(network),
        canForgeAuthorization,
        honestQuorumAvailable,
        livenessUnavailable: !honestQuorumAvailable,
      }));
      return;
    }
    const domain = domains[index];
    for (const state of STATES) {
      stateByDomain[domain] = state;
      visit(index + 1);
    }
    delete stateByDomain[domain];
  }
  visit(0);

  const forgeable = scenarios.filter((scenario) => scenario.canForgeAuthorization);
  const unavailable = scenarios.filter((scenario) => scenario.livenessUnavailable);
  const forgeableAndUnavailable = scenarios.filter((scenario) =>
    scenario.canForgeAuthorization && scenario.livenessUnavailable);
  const safeAndLive = scenarios.filter((scenario) =>
    !scenario.canForgeAuthorization && scenario.honestQuorumAvailable);

  return Object.freeze({
    protocol: "SNN-WITNESS-FAULT-MODEL-3STATE-DOMAIN-v1",
    authorityCount: all.length,
    controlDomainCount: domains.length,
    scenarioCount: scenarios.length,
    authorizationForgeableScenarioCount: forgeable.length,
    livenessUnavailableScenarioCount: unavailable.length,
    authorizationForgeableAndLivenessUnavailableScenarioCount: forgeableAndUnavailable.length,
    safeAndLiveScenarioCount: safeAndLive.length,
    scenarios: Object.freeze(scenarios),
  });
}
