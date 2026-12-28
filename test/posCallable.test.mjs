// JJL step C: routing between Cloud Functions and the JJL backend (src/lib/firebase/posCallable.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const SOURCE = ts.transpileModule(
  readFileSync(new URL("../src/lib/firebase/posCallable.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;
const BACKEND = "https://jjl-api.example";
const CREDENTIAL = { device_id: "device-1", device_credential: "secret-credential" };

/**
 * Loads a fresh copy of posCallable.ts with fake Firebase functions.
 * `backendUrl: null` leaves NEXT_PUBLIC_POS_BACKEND_URL unset.
 * `routing` is what getPosRouting does: an object to return, an Error to throw, or "never" to hang.
 */
function load({ backendUrl = BACKEND, routing = { keys: [], refreshSeconds: 300 }, credential = CREDENTIAL } = {}) {
  const calls = [];
  const routingRequests = [];
  let routingAnswer = routing;
  const fakeFunctions = {
    httpsCallable: (_functions, name) => {
      const fn = async (data) => {
        calls.push({ target: "firebase", name, data });
        return { data: { from: "firebase", name } };
      };
      fn.stream = `stream:${name}`;
      return fn;
    },
    httpsCallableFromURL: (_functions, url, options) => async (data) => {
      if (url.endsWith("/pos/callable/getPosRouting")) {
        routingRequests.push({ data, options });
        if (routingAnswer === "never") return new Promise(() => {});
        if (routingAnswer instanceof Error) throw routingAnswer;
        return { data: routingAnswer };
      }
      calls.push({ target: "backend", url, data });
      if (data?.fail) throw Object.assign(new Error("Máy POS không có quyền"), { code: "functions/permission-denied" });
      return { data: { from: "backend", url } };
    },
  };
  const previous = process.env.NEXT_PUBLIC_POS_BACKEND_URL;
  if (backendUrl === null) delete process.env.NEXT_PUBLIC_POS_BACKEND_URL;
  else process.env.NEXT_PUBLIC_POS_BACKEND_URL = backendUrl;
  const exports = {};
  try {
    new Function("require", "exports", SOURCE)((name) => {
      if (name === "firebase/functions") return fakeFunctions;
      if (name.endsWith("firebase/client")) return { functions: {} };
      if (name.endsWith("deviceEnrollmentService")) return { loadDeviceCredential: async () => credential };
      throw new Error(`Unexpected import: ${name}`);
    }, exports);
  } finally {
    if (previous === undefined) delete process.env.NEXT_PUBLIC_POS_BACKEND_URL;
    else process.env.NEXT_PUBLIC_POS_BACKEND_URL = previous;
  }
  return {
    ...exports,
    calls,
    routingRequests,
    setRouting: (answer) => { routingAnswer = answer; },
  };
}

function withClock(start) {
  const realNow = Date.now;
  let now = start;
  Date.now = () => now;
  return { advance: (ms) => { now += ms; }, restore: () => { Date.now = realNow; } };
}

test("routing keys are the function name, plus the action when data carries a string action", () => {
  const { posRoutingKey } = load();
  assert.equal(posRoutingKey("getPosAuthSession", { device_auth: {} }), "getPosAuthSession");
  assert.equal(posRoutingKey("getPosAuthSession", { action: "getOrders" }), "getPosAuthSession:getOrders");
  assert.equal(posRoutingKey("getPosAuthSession", { action: 5 }), "getPosAuthSession");
  assert.equal(posRoutingKey("payosPayment", null), "payosPayment");
});

test("builds without NEXT_PUBLIC_POS_BACKEND_URL use Cloud Functions directly", async () => {
  for (const backendUrl of [null, "", "  "]) {
    const pos = load({ backendUrl, routing: { keys: ["getPosAuthSession"], refreshSeconds: 300 } });
    const call = pos.posCallable("getPosAuthSession");
    assert.equal(call.stream, "stream:getPosAuthSession");
    await call({ device_auth: CREDENTIAL });
    assert.deepEqual(pos.calls.map((item) => item.target), ["firebase"]);
    assert.equal(pos.routingRequests.length, 0);
  }
});

test("routed calls go to the backend, everything else stays on Cloud Functions", async () => {
  const pos = load({ routing: { keys: ["getPosAuthSession", "resolvePosLoginIdentifier"], refreshSeconds: 300 } });
  await pos.posCallable("getPosAuthSession")({ device_auth: CREDENTIAL });
  await pos.posCallable("getPosAuthSession")({ device_auth: CREDENTIAL, action: "getOrders" });
  await pos.posCallable("resolvePosLoginIdentifier")({ device_auth: CREDENTIAL, identifier: "a" });
  await pos.posCallable("payosPayment")({ device_auth: CREDENTIAL, action: "watch" });

  assert.deepEqual(pos.calls.map((item) => [item.target, item.url ?? item.name]), [
    ["backend", `${BACKEND}/pos/callable/getPosAuthSession`],
    ["firebase", "getPosAuthSession"],
    ["backend", `${BACKEND}/pos/callable/resolvePosLoginIdentifier`],
    ["firebase", "payosPayment"],
  ]);
  // Routing is fetched once, and never sees the device credential.
  assert.equal(pos.routingRequests.length, 1);
  assert.deepEqual(pos.routingRequests[0].data, { device_auth: { device_id: "device-1" } });
  assert.deepEqual(pos.routingRequests[0].options, { timeout: 3000 });
});

test("concurrent first calls share one routing request", async () => {
  const pos = load({ routing: { keys: ["getPosAuthSession"], refreshSeconds: 300 } });
  const session = pos.posCallable("getPosAuthSession");
  await Promise.all([session({}), session({}), session({})]);
  assert.equal(pos.routingRequests.length, 1);
  assert.deepEqual(pos.calls.map((item) => item.target), ["backend", "backend", "backend"]);
});

test("routing failure sends every call to Cloud Functions and is retried a minute later", async () => {
  const clock = withClock(1_000_000);
  try {
    const pos = load({ routing: new Error("backend down") });
    const session = pos.posCallable("getPosAuthSession");
    await session({});
    clock.advance(59_000);
    await session({});
    assert.equal(pos.routingRequests.length, 1);

    pos.setRouting({ keys: ["getPosAuthSession"], refreshSeconds: 300 });
    clock.advance(2_000);
    await session({}); // stale (empty) routing is used while it refreshes
    await new Promise((resolve) => setImmediate(resolve));
    await session({});
    assert.equal(pos.routingRequests.length, 2);
    assert.deepEqual(pos.calls.map((item) => item.target), ["firebase", "firebase", "firebase", "backend"]);
  } finally {
    clock.restore();
  }
});

test("an unenrolled device stays on Cloud Functions", async () => {
  const pos = load({ credential: null, routing: { keys: ["getPosAuthSession"], refreshSeconds: 300 } });
  await pos.posCallable("getPosAuthSession")({});
  assert.deepEqual(pos.calls.map((item) => item.target), ["firebase"]);
  assert.equal(pos.routingRequests.length, 0);
});

test("the first call waits at most 1.5 seconds for routing", async () => {
  const pos = load({ routing: "never" });
  const started = performance.now();
  await pos.posCallable("getPosAuthSession")({});
  const waited = performance.now() - started;
  assert.ok(waited >= 1_400 && waited < 3_000, `waited ${waited} ms`);
  assert.deepEqual(pos.calls.map((item) => item.target), ["firebase"]);
});

test("later calls use the previous routing while a refresh hangs", async () => {
  const clock = withClock(5_000_000);
  try {
    const pos = load({ routing: { keys: ["getPosAuthSession"], refreshSeconds: 60 } });
    const session = pos.posCallable("getPosAuthSession");
    await session({});
    pos.setRouting("never");
    clock.advance(61_000);
    const started = performance.now();
    await session({});
    assert.ok(performance.now() - started < 500);
    assert.deepEqual(pos.calls.map((item) => item.target), ["backend", "backend"]);
    assert.equal(pos.routingRequests.length, 2);
  } finally {
    clock.restore();
  }
});

test("a failed backend call is not retried on Cloud Functions", async () => {
  const pos = load({ routing: { keys: ["getPosAuthSession"], refreshSeconds: 300 } });
  await assert.rejects(pos.posCallable("getPosAuthSession")({ fail: true }), { code: "functions/permission-denied" });
  assert.deepEqual(pos.calls.map((item) => item.target), ["backend"]);
});

test("a trailing slash in the backend URL is ignored", async () => {
  const pos = load({ backendUrl: `${BACKEND}/ `, routing: { keys: ["getPosAuthSession"], refreshSeconds: 300 } });
  await pos.posCallable("getPosAuthSession")({});
  assert.equal(pos.calls[0].url, `${BACKEND}/pos/callable/getPosAuthSession`);
});

test("isPosRouted answers from the same routing; builds without the backend never ask", async () => {
  const pos = load({ backendUrl: `${BACKEND}/`, routing: { keys: ["posEvents:payment-status"], refreshSeconds: 300 } });
  assert.equal(pos.posBackendUrl(), BACKEND);
  assert.equal(await pos.isPosRouted("posEvents:payment-status"), true);
  assert.equal(await pos.isPosRouted("posEvents:other"), false);
  assert.equal(pos.routingRequests.length, 1);

  const plain = load({ backendUrl: null });
  assert.equal(plain.posBackendUrl(), "");
  assert.equal(await plain.isPosRouted("posEvents:payment-status"), false);
  assert.equal(plain.routingRequests.length, 0);
});

test("posCallableForKey routes by its own key, whatever the routing of the action says", async () => {
  const key = "getPosAuthSession:retryOrderSync:hkOrderNumber";
  const link = { action: "retryOrderSync", payload: { localOrderId: "ORD-1", hkOrderNumber: "HK-1" } };
  const retry = { action: "retryOrderSync", payload: { localOrderId: "ORD-1" } };

  const actionOnly = load({ routing: { keys: ["getPosAuthSession:retryOrderSync"], refreshSeconds: 300 } });
  const linkCall = actionOnly.posCallableForKey("getPosAuthSession", key);
  assert.equal(linkCall.stream, "stream:getPosAuthSession");
  await linkCall(link);
  await actionOnly.posCallable("getPosAuthSession")(retry);
  assert.deepEqual(actionOnly.calls.map((item) => item.target), ["firebase", "backend"]);

  const keyOnly = load({ routing: { keys: [key], refreshSeconds: 300 } });
  await keyOnly.posCallableForKey("getPosAuthSession", key)(link);
  await keyOnly.posCallable("getPosAuthSession")(retry);
  assert.deepEqual(keyOnly.calls.map((item) => [item.target, item.url ?? item.name]), [
    ["backend", `${BACKEND}/pos/callable/getPosAuthSession`],
    ["firebase", "getPosAuthSession"],
  ]);
  assert.equal(keyOnly.routingRequests.length, 1);

  const plain = load({ backendUrl: null, routing: { keys: [key], refreshSeconds: 300 } });
  await plain.posCallableForKey("getPosAuthSession", key)(link);
  assert.deepEqual(plain.calls.map((item) => item.target), ["firebase"]);
  assert.equal(plain.routingRequests.length, 0);
});
