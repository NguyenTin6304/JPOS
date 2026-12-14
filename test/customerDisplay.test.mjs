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
