// Resource guard for open mining: binds to node/phone-resource-supervisor.js
// and a device resource adapter. No mining without real resources in production.
import { MiningWorkerSupervisor, PhoneResourcePolicy } from "../node/phone-resource-supervisor.js";
import { NodeDeviceResourceAdapter, AndroidDeviceResourceAdapter, DeviceResourceAdapter } from "../node/android-resource-adapter.js";

export function createResourceGuard({
  production = true,
  adapter = null,
  policy = null,
  maxWorkers = 1,
  now = Date.now,
  onStop = null,
} = {}) {
  const mode = production ? "production" : "test";
  const supervisor = new MiningWorkerSupervisor({
    resourceAdapter: adapter,
    policy,
    maxWorkers,
    now,
    onStop,
    mode,
  });
  return {
    supervisor,
    production: supervisor.productionMode,
    canMine() {
      try {
        if (supervisor.productionMode && !supervisor.resourceAdapter) return false;
        const allowed = supervisor.allowedWorkerCount();
        return allowed > 0;
      } catch {
        return false;
      }
    },
    check() {
      if (supervisor.productionMode && !supervisor.resourceAdapter) {
        throw new Error("PHONE_RESOURCE_ADAPTER_REQUIRED");
      }
      const evalRes = supervisor.policy.evaluate(supervisor.resourceAdapter ? supervisor.resourceAdapter.read() : {}, 0);
      if (!evalRes.ok) throw new Error(evalRes.reason || "resources unavailable");
      return evalRes;
    },
    allowedWorkers() {
      try { return supervisor.allowedWorkerCount(); } catch { return 0; }
    },
    startWorker(id, worker) { return supervisor.startWorker(id, worker); },
    stopWorker(id) { return supervisor.stopWorker(id); },
    stopAll(reason) { return supervisor.stopAll(reason); },
    enforce() { return supervisor.enforce(); },
  };
}

export function wrapAdapter(adapter) {
  if (!adapter) return null;
  if (typeof adapter.read === "function") return adapter;
  return { read: () => adapter };
}

export { NodeDeviceResourceAdapter, AndroidDeviceResourceAdapter, DeviceResourceAdapter, PhoneResourcePolicy };

export default createResourceGuard;
