import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RoundBeacon,
  beaconFromReveals,
  beaconSeed,
  verifyBeacon,
} from "../node/round-beacon.js";

test("P30 round beacon: a tampered reveal, missing commit or unrevealed commit is refused without producing a seed", () => {
  const beacon = new RoundBeacon({ roundId: "round-30", chainId: "chain-30" });
  beacon.commit("alice", "alice-secret", "alice-nonce");
  beacon.commit("bob", "bob-secret", "bob-nonce");

  assert.throws(
    () => beacon.reveal("alice", "tampered-secret", "alice-nonce"),
    (error) => error.code === "BEACON_REVEAL_MISMATCH",
  );
  assert.equal(beacon.reveals.size, 0);
  assert.throws(
    () => beacon.reveal("mallory", "mallory-secret", "mallory-nonce"),
    (error) => error.code === "BEACON_COMMIT_MISSING",
  );
  assert.throws(
    () => beacon.finalize(),
    (error) => error.code === "BEACON_REVEAL_MISSING",
  );
  assert.equal(beacon.finalized, false);
  assert.equal(beacon.verify(), false);

  beacon.reveal("alice", "alice-secret", "alice-nonce");
  assert.throws(
    () => beacon.finalize(),
    (error) => error.code === "BEACON_REVEAL_MISSING",
  );
  beacon.reveal("bob", "bob-secret", "bob-nonce");
  const seed = beacon.finalize();
  assert.match(seed, /^[0-9a-f]{64}$/);
  assert.equal(beacon.verify(), true);
});

test("P30 round beacon: seed recomputation matches across nodes and rejects a tampered seed, reveal or round binding", () => {
  const reveals = [
    { participant: "alice", value: "a", nonce: "n-a" },
    { participant: "bob", value: "b", nonce: "n-b" },
    { participant: "carol", value: "c", nonce: "n-c" },
  ];
  const first = beaconFromReveals({ roundId: "round-30", chainId: "chain-30", reveals });
  const second = beaconFromReveals({ roundId: "round-30", chainId: "chain-30", reveals });
  assert.equal(first.seed, second.seed);
  assert.equal(beaconSeed(first.toJSON()), first.seed);
  assert.equal(verifyBeacon(first.toJSON()), true);

  const tamperedSeed = { ...first.toJSON(), seed: "00".repeat(32) };
  assert.equal(verifyBeacon(tamperedSeed), false);

  const tamperedReveal = first.toJSON();
  tamperedReveal.reveals.alice.value = "tampered";
  assert.equal(verifyBeacon(tamperedReveal), false);

  const otherRound = beaconFromReveals({ roundId: "round-31", chainId: "chain-30", reveals });
  const otherChain = beaconFromReveals({ roundId: "round-30", chainId: "chain-31", reveals });
  assert.notEqual(otherRound.seed, first.seed);
  assert.notEqual(otherChain.seed, first.seed);
});
