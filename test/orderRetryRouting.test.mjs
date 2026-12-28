// JJL step C: which side handles "Đồng bộ lại" (retryOrderSync in src/lib/services/orderService.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const SOURCE = ts.transpileModule(
  readFileSync(new URL("../src/lib/services/orderService.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;

function load() {
  const calls = [];
  const callable = (via) => (...args) => async (data) => {
    calls.push({ via, name: args.at(-1), data });
    return { data: { localOrderId: data.payload.localOrderId, status: "SYNC_PENDING", queued: true } };
  };
  const exports = {};
  new Function("require", "exports", SOURCE)((name) => {
    if (name === "firebase/functions") return { httpsCallable: callable("cloud-functions") };
    if (name.endsWith("firebase/client")) return { functions: {} };
    if (name.endsWith("firebase/posCallable")) {
      return {
        posCallable: callable("routing"),
        posCallableForKey: (name, key) => callable(`routing by ${key}`)(name),
      };
    }
    if (name.endsWith("deviceEnrollmentService")) {
      return { withDeviceAuth: async (data) => ({ ...data, device_auth: { device_id: "device-1" } }) };
    }
    throw new Error(`Unexpected import: ${name}`);
  }, exports);
  return { ...exports, calls };
}

test("a plain retry follows the routing", async () => {
  const { retryOrderSync, calls } = load();
  const result = await retryOrderSync("ORD-1");

  assert.deepEqual(result, { localOrderId: "ORD-1", status: "SYNC_PENDING", queued: true });
  assert.deepEqual(calls, [{
    via: "routing",
    name: "getPosAuthSession",
    data: {
      action: "retryOrderSync",
      payload: { localOrderId: "ORD-1" },
      device_auth: { device_id: "device-1" },
    },
  }]);
});

test("linking an HK order number follows its own routing key, given only when the backend can ask HK", async () => {
  const { retryOrderSync, calls } = load();
  await retryOrderSync("ORD-1", "HK-20261214-0001");

  assert.deepEqual(calls, [{
    via: "routing by getPosAuthSession:retryOrderSync:hkOrderNumber",
    name: "getPosAuthSession",
    data: {
      action: "retryOrderSync",
      payload: { localOrderId: "ORD-1", hkOrderNumber: "HK-20261214-0001" },
      device_auth: { device_id: "device-1" },
    },
  }]);
});
