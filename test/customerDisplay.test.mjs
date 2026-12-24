import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as display from "../src/lib/utils/customerDisplayState.ts";

const items = [{ goodsName: "Vé vào cửa", quantity: 1, price: 100_000 }];
const payment = {
  session: { status: "PENDING", qrCode: "test-qr" },
  fixedTransfer: null,
  nextAction: "WAIT",
  remainingSeconds: 60,
  hasError: false,
  isCartLocked: true,
  isBusy: false,
};
const checkout = { items, paymentMethod: "QR_CODE", orderStatus: "DRAFT", payment, lastOrder: null };

test("a cancelled order hides its old QR and keeps the current cart visible", () => {
  assert.equal(display.createCustomerDisplayState(checkout).mode, "TRANSFER");

  const cancelled = display.createCustomerDisplayState({ ...checkout, orderStatus: "CANCELLED" });
  assert.equal(cancelled.mode, "CART");
  assert.equal(cancelled.order.totalAmount, 100_000);
  assert.deepEqual(cancelled.payment, { status: "NOT_STARTED", qr: null });
});

test("a cleared cancelled order never displays success from the previous snapshot", () => {
  const lastOrder = display.createCustomerDisplayOrderSnapshot(items, "QR_CODE");
  const input = { ...checkout, items: [], lastOrder, payment: { ...payment, nextAction: "COMPLETED" } };

  assert.equal(display.createCustomerDisplayState({ ...input, orderStatus: "CANCELLED" }).mode, "IDLE");
  assert.equal(display.createCustomerDisplayState({ ...input, orderStatus: "LOCAL_PAID" }).mode, "SUCCESS");
});

function connectionHarness({ failFirstListen = false } = {}) {
  let effect;
  let listener;
  let state;
  let tick;
  let intervalMs;
  let elapsed = 0;
  let listenCount = 0;
  let requests = 0;
  let cashierState;
  const dependencies = {
    "@tauri-apps/api/core": { isTauri: () => false },
    react: {
      useEffect: (callback) => { effect = callback; },
      useState: (initial) => {
        state = initial();
        return [state, (next) => { state = typeof next === "function" ? next(state) : next; }];
      },
    },
    "@/lib/services/customerDisplayBridge": {
      async listenCustomerDisplayState(callback) {
        listenCount++;
        if (failFirstListen && listenCount === 1) throw new Error("Listener unavailable");
        listener = callback;
        return () => { listener = undefined; };
      },
      async announceCustomerDisplayReady() {
        requests++;
        if (cashierState) listener(cashierState);
      },
    },
    "@/lib/utils/customerDisplayState": display,
  };
  const source = readFileSync(new URL("../src/lib/hooks/useCustomerDisplayState.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  const window = {
    setInterval(callback, delay) {
      tick = callback;
      intervalMs = delay;
      return 1;
    },
    clearInterval() { tick = undefined; },
  };
  new Function("require", "exports", "window", "Date", "console", outputText)(
    (name) => dependencies[name], exports, window, { now: () => elapsed }, { error() {} },
  );
  exports.useCustomerDisplayState();
  const dispose = effect();
  return {
    get state() { return state; },
    get requests() { return requests; },
    get running() { return Boolean(tick || listener); },
    setCashierState(next) { cashierState = next; },
    async advance() {
      elapsed += intervalMs;
      tick();
      await Promise.resolve();
    },
    dispose,
  };
}

test("the display recovers from a missed opening request and a later loss of the cashier window", async () => {
  const connection = connectionHarness();
  await Promise.resolve();
  assert.equal(connection.requests, 1);
  await connection.advance();
  assert.equal(connection.state.connectionStatus, "DISCONNECTED");

  const transfer = display.createCustomerDisplayState(checkout);
  connection.setCashierState(transfer);
  await connection.advance();
  assert.deepEqual(connection.state, transfer);

  connection.setCashierState(undefined);
  for (let i = 0; i < 3; i++) await connection.advance();
  assert.deepEqual(connection.state, display.createIdleCustomerDisplayState("DISCONNECTED"));

  const cart = display.createCustomerDisplayState({ ...checkout, paymentMethod: "CASH" });
  connection.setCashierState(cart);
  await connection.advance();
  assert.deepEqual(connection.state, cart);
  connection.dispose();
  assert.equal(connection.running, false);
});

test("the display retries a failed event subscription", async () => {
  const connection = connectionHarness({ failFirstListen: true });
  await Promise.resolve();
  const idle = display.createIdleCustomerDisplayState("CONNECTED");
  connection.setCashierState(idle);
  await connection.advance();
  assert.deepEqual(connection.state, idle);
  assert.equal(connection.requests, 1);
  connection.dispose();
});

function nativeHarness() {
  const source = readFileSync(new URL("../src/lib/services/customerDisplayBridge.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  let now = 100_000;
  let stored = { session: 0, revision: 0, payload: null, sentAt: 0 };
  let listener, tick, state, blocked;
  let subscriptions = 0;
  const timers = new Map();
  const window = {
    setInterval(fn, delay) { assert.equal(delay, 1000); tick = fn; return 1; },
    clearInterval() { tick = undefined; },
    setTimeout(fn, delay) { timers.set(fn, now + delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  };
  const dependencies = {
    "@tauri-apps/api/core": {
      isTauri: () => true,
      async invoke(command, args) {
        if (command === "publish_customer_display") {
          stored = args;
          return;
        }
        assert.equal(command, "read_customer_display");
        const snapshot = { ...stored, ageMs: now - stored.sentAt };
        if (blocked) {
          const wait = blocked;
          blocked = undefined;
          await wait;
        }
        return snapshot;
      },
    },
    "@tauri-apps/api/event": {
      async listen(_, fn) {
        subscriptions++;
        listener = fn;
        return () => { if (listener === fn) listener = undefined; };
      },
    },
  };
  const bridge = {};
  new Function("require", "exports", "window", "Date", "performance", outputText)(
    (name) => dependencies[name], bridge, window, { now: () => now }, { timeOrigin: 123 },
  );
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return {
    get state() { return state; },
    get subscriptions() { return subscriptions; },
    get running() { return Boolean(listener || tick || timers.size); },
    start() { return bridge.watchNativeDisplay((next) => { state = next; }); },
    publish: bridge.publishCustomerDisplayState,
    event(revision = stored.revision) { listener({ payload: [stored.session, revision] }); },
    holdRead() {
      const { promise, resolve } = Promise.withResolvers();
      blocked = promise;
      return resolve;
    },
    flush,
    async advance(seconds) {
      for (let i = 0; i < seconds; i++) {
        now += 1000;
        for (const [fn, due] of timers) if (due <= now) fn();
        tick();
        await flush();
      }
    },
  };
}

test("native polling survives 15 seconds of silent listeners and follows rapid cart changes", async () => {
  const c = nativeHarness();
  const cart = display.createCustomerDisplayState({ ...checkout, paymentMethod: "CASH" });
  await c.publish(cart);
  const stop = c.start();
  await c.flush();
  assert.deepEqual(c.state, cart);
  for (let second = 1; second <= 15; second++) {
    for (let i = 1; i <= 10; i++) {
      await c.publish({ ...cart, order: { ...cart.order, totalAmount: second * 100 + i } });
    }
    await c.advance(1);
    assert.equal(c.state.order.totalAmount, second * 100 + 10);
  }
  assert.ok(c.subscriptions >= 2);
  stop();
  assert.equal(c.running, false);
});

test("native polling removes a cancelled QR without any event and rejects a late notification", async () => {
  const c = nativeHarness();
  await c.publish(display.createCustomerDisplayState(checkout));
  const stop = c.start();
  await c.flush();
  assert.equal(c.state.payment.qr.value, "test-qr");
  const cancelled = display.createCustomerDisplayState({ ...checkout, orderStatus: "CANCELLED" });
  await c.publish(cancelled);
  await c.advance(1);
  assert.deepEqual(c.state, cancelled);
  c.event(1);
  await c.flush();
  assert.deepEqual(c.state, cancelled);
  stop();
});

test("reopening the native display cannot revive an expired snapshot", async () => {
  const c = nativeHarness();
  await c.publish(display.createCustomerDisplayState(checkout));
  const stop = c.start();
  await c.flush();
  await c.advance(6);
  stop();
  const close = c.start();
  await c.flush();
  assert.equal(c.state, null);
  const cart = display.createCustomerDisplayState({ ...checkout, paymentMethod: "CASH" });
  await c.publish(cart);
  c.event();
  await c.flush();
  assert.deepEqual(c.state, cart);
  close();
  assert.equal(c.running, false);
});

test("native cancellation survives a delayed QR event and a hung read", async () => {
  const c = nativeHarness();
  const qr = display.createCustomerDisplayState(checkout);
  const cancelled = display.createCustomerDisplayState({ ...checkout, orderStatus: "CANCELLED" });
  await c.publish(qr);
  const stop = c.start();
  await c.flush();
  assert.equal(c.state.mode, "TRANSFER");
  const release = c.holdRead();
  await c.advance(1);
  await c.publish(cancelled);
  c.event();
  await c.advance(2);
  assert.deepEqual(c.state, cancelled);
  release();
  c.event(1);
  await c.flush();
  assert.deepEqual(c.state, cancelled);
  await c.publish(null);
  c.event();
  await c.flush();
  assert.equal(c.state, null);
  stop();
});

test("native polling cannot renew stale dynamic or manual QR and reconnects on a fresh write", async () => {
  for (const manualConfirmationRequired of [false, true]) {
    const c = nativeHarness();
    const transfer = display.createCustomerDisplayState(checkout);
    transfer.payment.qr.manualConfirmationRequired = manualConfirmationRequired;
    await c.publish(transfer);
    const stop = c.start();
    await c.flush();
    await c.advance(4);
    assert.equal(c.state.mode, "TRANSFER");
    await c.advance(1);
    assert.equal(c.state, null);
    const cart = display.createCustomerDisplayState({ ...checkout, orderStatus: "CANCELLED" });
    await c.publish(cart);
    await c.advance(1);
    assert.deepEqual(c.state, cart);
    await c.advance(9);
    assert.equal(c.state, null);
    stop();
  }
});

test("the native cashier heartbeat follows cancellation and clears data on cleanup", async () => {
  const source = readFileSync(new URL("../src/lib/hooks/useDisplayPublisher.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  let tick, cleanup;
  const writes = [];
  const dependencies = {
    react: {
      useCallback: (fn) => fn,
      useRef: (current) => ({ current }),
      useEffect: (effect) => { cleanup = effect(); },
    },
    "@tauri-apps/api/core": { isTauri: () => true },
    "@/lib/contexts/AuthContext": {
      useAuth: () => ({ user: { uid: "one" }, userDoc: {}, effectiveWarehouseId: "shop" }),
    },
    "@/lib/services/customerDisplayBridge": {
      async publishCustomerDisplayState(state) { writes.push(state); },
    },
    "@/lib/utils/customerDisplayState": display,
  };
  const exports = {};
  new Function("require", "exports", "window", outputText)(
    (name) => dependencies[name], exports, {
      setInterval(fn, delay) { assert.equal(delay, 2000); tick = fn; return 1; },
      clearInterval() { tick = undefined; },
    },
  );
  const publish = exports.useDisplayPublisher();
  const transfer = display.createCustomerDisplayState(checkout);
  const cart = display.createCustomerDisplayState({ ...checkout, orderStatus: "CANCELLED" });
  await publish(transfer);
  tick();
  await publish(cart);
  tick();
  const delayedTick = tick;
  cleanup();
  delayedTick();
  assert.equal(tick, undefined);
  await exports.useDisplayPublisher(false)(transfer);
  assert.deepEqual(writes, [transfer, transfer, cart, cart, null]);
});
