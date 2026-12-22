import { createWitnessAuthorityHighWaterStore } from "../node/witness-authority-highwater-store.js";

function snapshot(value) {
  return value === null ? null : JSON.parse(JSON.stringify(value));
}

export function createMemoryHighWaterAnchor() {
  let stored = null;
  let failureMode = null;
  let casCalls = 0;
  return {
    async read() {
      return snapshot(stored);
    },
    async compareAndSet({ expected, next }) {
      casCalls += 1;
      if (failureMode === "throw") throw new Error("anchor unavailable");
      if (failureMode === "false") return false;
      if (JSON.stringify(stored) !== JSON.stringify(expected)) return false;
      stored = snapshot(next);
      return true;
    },
    snapshot: () => snapshot(stored),
    restore(value) { stored = snapshot(value); },
    setFailureMode(mode) { failureMode = mode; },
    casCalls: () => casCalls,
  };
}

export async function createHighWaterFixture(
  authoritySet,
  anchor = createMemoryHighWaterAnchor(),
) {
  const store = createWitnessAuthorityHighWaterStore({ authoritySet, anchor });
  const initialState = await store.initialize();
  return { anchor, store, initialState };
}
