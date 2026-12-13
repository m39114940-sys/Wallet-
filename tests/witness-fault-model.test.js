import test from "node:test";
import assert from "node:assert/strict";
import { enumerateWitnessFaultScenarios } from "../node/witness-fault-model.js";

function independentGroups() {
  return {
    fixedAuthorities: Array.from({ length: 4 }, (_, i) => ({
      authorityId: "fixed-" + i, controlDomainId: "fixed-domain-" + i,
    })),
    networkAuthorities: Array.from({ length: 4 }, (_, i) => ({
      authorityId: "network-" + i, controlDomainId: "network-domain-" + i,
    })),
  };
}

test("enumerates every three-state assignment for eight independent domains", () => {
  const result = enumerateWitnessFaultScenarios(independentGroups());
  assert.equal(result.controlDomainCount, 8);
  assert.equal(result.scenarioCount, 6561);
  assert.equal(result.scenarios.length, 6561);
  assert.ok(result.authorizationForgeableScenarioCount > 0);
  assert.ok(result.livenessUnavailableScenarioCount > 0);
});

test("separate quorums require Byzantine control of at least three authorities in each group", () => {
  const result = enumerateWitnessFaultScenarios(independentGroups());
  for (const scenario of result.scenarios) {
    if (scenario.fixed.byzantine < 3 || scenario.network.byzantine < 3) {
      assert.equal(scenario.canForgeAuthorization, false);
    }
  }
});

test("reports overlapping forgeable and unavailable scenarios without double subtraction", () => {
  const result = enumerateWitnessFaultScenarios(independentGroups());
  assert.equal(result.authorizationForgeableScenarioCount, 81);
  assert.equal(result.livenessUnavailableScenarioCount, 6480);
  assert.equal(result.authorizationForgeableAndLivenessUnavailableScenarioCount, 81);
  assert.equal(result.safeAndLiveScenarioCount, 81);
  assert.equal(
    result.safeAndLiveScenarioCount + result.livenessUnavailableScenarioCount,
    result.scenarioCount,
  );
  assert.ok(result.scenarios.every((scenario) =>
    !scenario.canForgeAuthorization || scenario.livenessUnavailable));
});

test("shared control domains expose correlated compromise across both committees", () => {
  const groups = independentGroups();
  groups.fixedAuthorities = groups.fixedAuthorities.map((authority, i) => ({
    ...authority, controlDomainId: i < 3 ? "shared-provider" : authority.controlDomainId,
  }));
  groups.networkAuthorities = groups.networkAuthorities.map((authority, i) => ({
    ...authority, controlDomainId: i < 3 ? "shared-provider" : authority.controlDomainId,
  }));
  const result = enumerateWitnessFaultScenarios(groups);
  assert.ok(result.scenarios.some((scenario) =>
    scenario.domainStates["shared-provider"] === "BYZANTINE" &&
    scenario.fixed.byzantine >= 3 && scenario.network.byzantine >= 3 &&
    scenario.canForgeAuthorization));
});

test("rejects duplicate authority identities and malformed group sizes", () => {
  const groups = independentGroups();
  groups.networkAuthorities[0].authorityId = groups.fixedAuthorities[0].authorityId;
  assert.throws(() => enumerateWitnessFaultScenarios(groups), /AUTHORITY_INVALID_OR_DUPLICATED/);
  assert.throws(() => enumerateWitnessFaultScenarios({ fixedAuthorities: [], networkAuthorities: [] }), /MUST_HAVE_FOUR/);
});
