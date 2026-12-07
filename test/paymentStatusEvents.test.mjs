// JJL step C, phase 3: payment status over Server-Sent Events from the JJL backend
// (src/lib/services/paymentStatusService.ts, routing key "posEvents:payment-status").
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { mock } from "node:test";
import ts from "typescript";

const SOURCE = ts.transpileModule(
  readFileSync(new URL("../src/lib/services/paymentStatusService.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;
const BACKEND = "https://jjl-api.example";
const CREDENTIAL = { device_id: "device-1", device_credential: "secret-credential" };
const TOKEN = "id-token-of-cashier";
const ORDER_ID = "ORD-1796000000000-SSE001";
const WATCH_ID = "a1".repeat(32);
const PENDING = {
  localOrderId: ORDER_ID,
  orderKind: "STANDARD",
  orderStatus: "DRAFT",
  orderCode: 1796000001,
  paymentStatus: "PENDING",
  paymentVerificationStatus: "VERIFIED",
  providerConfirmedAt: null,
  paidAt: null,
  confirmationSource: null,
  updatedAt: "2026-12-07T03:00:00.000Z",
};
const PAID = {
  ...PENDING,
  orderStatus: "LOCAL_PAID",
  paymentStatus: "PAID",
  providerConfirmedAt: "2026-12-07T03:01:00.000Z",
  paidAt: "2026-12-07T03:01:00.000Z",
  confirmationSource: "WEBHOOK",
  updatedAt: "2026-12-07T03:01:00.000Z",
};

/** Loads a fresh copy of paymentStatusService.ts with fake Firebase, device and routing modules. */
function load({ backendUrl = BACKEND, routed = true } = {}) {
  const firestore = { listens: [], stops: 0 };
  const routing = { routed, checks: 0 };
  const exports = {};
  new Function("require", "exports", SOURCE)((name) => {
    if (name === "firebase/firestore") return {
      doc: (_db, collection, id) => ({ path: `${collection}/${id}` }),
      onSnapshot: (ref, _options, success, error) => {
        firestore.listens.push({ ref, success, error });
        return () => { firestore.stops++; };
      },
    };
    if (name.endsWith("firebase/client")) return { db: {}, auth: { currentUser: { getIdToken: async () => TOKEN } } };
    if (name.endsWith("firebase/collections")) return { POS_CLIENT_COLLECTIONS: { paymentStatus: "pos_payment_status" } };
    if (name.endsWith("deviceEnrollmentService")) return { withDeviceAuth: async (data) => ({ ...data, device_auth: CREDENTIAL }) };
    if (name.endsWith("firebase/posCallable")) return {
      posBackendUrl: () => backendUrl,
      isPosRouted: async (key) => {
        routing.checks++;
        return routing.routed && key === "posEvents:payment-status";
      },
      posCallable: () => async () => ({ data: {} }),
    };
    throw new Error(`Unexpected import: ${name}`);
  }, exports);
  return { ...exports, firestore, routing };
}

/** A fake backend: each fetch gets the next queued answer (default: an open event stream the test writes to). */
function fakeBackend() {
  const requests = [];
  const answers = [];
  const encoder = new TextEncoder();
  const fetch = async (url, init) => {
    const request = { url, init, body: JSON.parse(init.body), aborted: false, controller: null };
    requests.push(request);
    init.signal.addEventListener("abort", () => {
      request.aborted = true;
      try {
        request.controller?.error(new DOMException("This operation was aborted", "AbortError"));
      } catch {
        // Already closed.
      }
    });
    const answer = answers.shift() ?? { status: 200 };
    if (answer.status !== 200) {
      return new Response(JSON.stringify({ error: { message: "Từ chối", status: "PERMISSION_DENIED" } }), {
        status: answer.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    const body = new ReadableStream({ start(controller) { request.controller = controller; } });
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
  };
  return {
    fetch,
    requests,
    answer: (status) => answers.push({ status }),
    send: (index, text) => requests[index].controller.enqueue(encoder.encode(text)),
    end: (index) => requests[index].controller.close(),
  };
}

function event(data) {
  return `event: payment-status\ndata: ${JSON.stringify(data)}\n\n`;
}

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function until(condition) {
  for (let i = 0; i < 500; i++) {
    if (condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("Hết giờ chờ");
}

/** Runs `body` with a fake backend as global fetch, fake timers, and captured console warnings. */
async function withBackend(body) {
  const backend = fakeBackend();
  const realFetch = globalThis.fetch;
  const realWarn = console.warn;
  const warnings = [];
  globalThis.fetch = backend.fetch;
  console.warn = (...args) => warnings.push(args.map(String).join(" "));
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await body(backend, warnings);
  } finally {
    for (const stop of openWatches.splice(0)) stop();
    mock.timers.reset();
    globalThis.fetch = realFetch;
    console.warn = realWarn;
  }
  // No secret ever reaches the console.
  for (const warning of warnings) {
    for (const secret of [TOKEN, CREDENTIAL.device_credential, WATCH_ID]) assert.equal(warning.includes(secret), false);
  }
}

// Every watch a test opens is stopped when the test ends, even if an assertion failed first.
const openWatches = [];

function watch(service, localOrderId) {
  const statuses = [];
  const health = [];
  const stop = service.watchPaymentStatus(WATCH_ID, (status) => statuses.push(status), (healthy) => health.push(healthy), localOrderId);
  openWatches.push(stop);
  return { statuses, health, stop };
}

test("routed devices read payment status from the backend stream", async () => {
  await withBackend(async (backend) => {
    const service = load();
    const { statuses, health, stop } = watch(service, ORDER_ID);

    await until(() => backend.requests.length === 1);
    const [request] = backend.requests;
    assert.equal(request.url, `${BACKEND}/pos/events`);
    assert.equal(request.init.method, "POST");
    assert.deepEqual(request.init.headers, { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" });
    assert.deepEqual(request.body, { data: { localOrderId: ORDER_ID, watchId: WATCH_ID, device_auth: CREDENTIAL } });

    backend.send(0, ": ping\n\n");
    const text = event(PENDING);
    backend.send(0, text.slice(0, 30));
    await settle();
    assert.deepEqual(statuses, []);
    backend.send(0, text.slice(30) + event(PAID));
    await until(() => statuses.length === 2);
    assert.deepEqual(statuses, [PENDING, PAID]);
    assert.deepEqual(health, [true, true]);
    assert.equal(service.firestore.listens.length, 0);

    stop();
    await until(() => request.aborted);
    await settle();
    assert.equal(backend.requests.length, 1);
    assert.deepEqual(health, [true, true]);
  });
});

test("a stream that ends is unhealthy until it reconnects a second later", async () => {
  await withBackend(async (backend) => {
    const { statuses, health, stop } = watch(load(), ORDER_ID);
    await until(() => backend.requests.length === 1);
    backend.send(0, event(PENDING));
    await until(() => statuses.length === 1);

    // The backend closes streams after 25 minutes, and on deploy.
    backend.end(0);
    await until(() => health.at(-1) === false);
    mock.timers.tick(999);
    await settle();
    assert.equal(backend.requests.length, 1);
    mock.timers.tick(1);
    await until(() => backend.requests.length === 2);
    backend.send(1, event(PAID));
    await until(() => statuses.length === 2);
    assert.deepEqual(health, [true, false, true]);
    stop();
  });
});

test("refused streams back off, and a device taken off the backend goes back to Firestore", async () => {
  await withBackend(async (backend, warnings) => {
    backend.answer(403);
    backend.answer(503);
    const service = load();
    const { statuses, health, stop } = watch(service, ORDER_ID);

    await until(() => backend.requests.length === 1 && health.length === 1);
    assert.deepEqual(health, [false]);
    mock.timers.tick(1_999);
    await settle();
    assert.equal(backend.requests.length, 1);
    mock.timers.tick(1);
    await until(() => backend.requests.length === 2 && health.length === 2);

    service.routing.routed = false;
    mock.timers.tick(4_000);
    await until(() => service.firestore.listens.length === 1);
    assert.equal(service.firestore.listens[0].ref.path, `pos_payment_status/${WATCH_ID}`);
    assert.equal(backend.requests.length, 2);
    assert.deepEqual(statuses, []);
    assert.equal(warnings.length, 2);

    stop();
    assert.equal(service.firestore.stops, 1);
  });
});

test("a silent connection is dropped after 45 seconds and reopened", async () => {
  await withBackend(async (backend) => {
    const { health, stop } = watch(load(), ORDER_ID);
    await until(() => backend.requests.length === 1);
    backend.send(0, ": ping\n\n");
    await settle();

    mock.timers.tick(44_999);
    await settle();
    assert.equal(backend.requests[0].aborted, false);
    mock.timers.tick(1);
    await until(() => backend.requests[0].aborted && health.at(-1) === false);
    mock.timers.tick(2_000);
    await until(() => backend.requests.length === 2);
    stop();
  });
});

test("builds without the backend, and calls without the order id, listen to Firestore right away", async () => {
  await withBackend(async (backend) => {
    for (const [service, localOrderId] of [[load({ backendUrl: "" }), ORDER_ID], [load(), undefined]]) {
      const { stop } = watch(service, localOrderId);
      assert.equal(service.firestore.listens.length, 1);
      assert.equal(service.routing.checks, 0);
      stop();
      assert.equal(service.firestore.stops, 1);
    }
    await settle();
    assert.equal(backend.requests.length, 0);
  });
});

test("devices not routed to the backend listen to Firestore", async () => {
  await withBackend(async (backend) => {
    const service = load({ routed: false });
    const { statuses, health, stop } = watch(service, ORDER_ID);

    await until(() => service.firestore.listens.length === 1);
    const snapshot = { exists: () => true, data: () => PAID, metadata: { fromCache: false, hasPendingWrites: false } };
    service.firestore.listens[0].success(snapshot);
    assert.deepEqual(statuses, [PAID]);
    assert.deepEqual(health, [true]);
    stop();
    assert.equal(service.firestore.stops, 1);
    assert.equal(backend.requests.length, 0);
  });
});

test("stopping before routing answers opens nothing", async () => {
  await withBackend(async (backend) => {
    const service = load();
    const { stop } = watch(service, ORDER_ID);
    stop();
    await settle();
    assert.equal(backend.requests.length, 0);
    assert.equal(service.firestore.listens.length, 0);
  });
});

test("event blocks are parsed like EventSource", () => {
  const { parseServerSentEvent } = load();
  assert.deepEqual(parseServerSentEvent('event: payment-status\ndata: {"a":1}'), { name: "payment-status", data: '{"a":1}' });
  assert.deepEqual(parseServerSentEvent("data:x\ndata: y\nid: 7"), { name: "message", data: "x\ny" });
  assert.equal(parseServerSentEvent(": ping"), null);
  assert.equal(parseServerSentEvent("event: payment-status"), null);
});
