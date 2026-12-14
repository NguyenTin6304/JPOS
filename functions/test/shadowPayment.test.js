/* eslint-disable @typescript-eslint/no-require-imports */
// Runs the real QR payment and voucher code on an in-memory Firestore and a fake
// PayOS, and records every shadow command together with the order and the
// voucher redemptions as Firestore holds them at that moment. With
// SHADOW_FIXTURE_OUT set, the recording is written to a file: the JJL Data Sync
// backend replays it and must rebuild the documents at every step.
// All data here is made up. No network, no Firestore, no PayOS.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const { ConnectionError } = require("@payos/node");
const { db } = require("../lib/config/firebase");
const auth = require("../lib/services/posAuthService");
const payosService = require("../lib/services/payosService");
const {
  cancelPayOSPaymentForUser,
  confirmPayOSPaymentManuallyForUser,
  createPayOSPaymentForUser,
  getPayOSPaymentStatusForUser,
  handlePayOSPaymentTimeoutForUser,
  recreatePayOSPaymentForUser,
  resumePayOSPaymentForUser,
} = require("../lib/payment/payosFunctions");
const {
  handlePayOSReconciliation,
  reconcilePendingPayOSPayments,
} = require("../lib/payment/payosReconciliation");
const { payosWebhook } = require("../lib/payment/payosWebhook");
const { createPaymentWatch } = require("../lib/payment/paymentStatusProjection");
const {
  checkoutPosOrderForUser,
  getPosOrderForUser,
  onOrderLocalPaid,
  preparePosOrderForUser,
  retryFailedOrderSyncs,
  retryPosOrderSyncForUser,
} = require("../lib/order/functions");
const { runShadowedTransaction } = require("../lib/services/shadowTransaction");
const memberPackageService = require("../lib/services/memberPackageService");
const { MemberRemoteApiError } = require("../lib/member/functions");
const {
  finalizeMemberPackageSaleForUser,
  prepareMemberPackageOrderForUser,
  sellMemberPackageForCashForUser,
} = require("../lib/member/packageFunctions");

const USER = "cashier-1";
const OPERATOR_NAME = "Thu ngân giả";
const WAREHOUSE = "w1";
const WAREHOUSE_CODE = "LM81";
const DEVICE = "pos-1";
const SHOP = 7;
const device = { id: DEVICE, warehouseId: WAREHOUSE, paymentLatencyOptimizationEnabled: false };
const START = Date.parse("2026-11-09T02:00:00.000Z");
const MINUTE = 60_000;

// Every reading of the clock moves it by 1 ms, as on a real machine, so a backend
// rule that assumes two separately taken timestamps are equal fails here.
const RealDate = Date;
let clockMs = START;
class FakeDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) {
      clockMs += 1;
      super(clockMs);
    } else {
      super(...args);
    }
  }

  static now() {
    clockMs += 1;
    return clockMs;
  }
}
const tick = (ms) => { clockMs += ms; };

let store;
let steps;
let initial;
let unmirroredWrites;
let writeWithoutCommand;
let allowTwoWritesPerCommand;
let stopAfterOperation;
let stopped;
let orderId;
let payos;
let hk;
let scenarioCount = 0;
const recordings = [];

function assertNoUndefined(value, path = "") {
  // Firestore refuses undefined values, and JPOS does not set ignoreUndefinedProperties.
  assert.notEqual(value, undefined, `undefined value at ${path}`);
  if (Array.isArray(value)) value.forEach((item, index) => assertNoUndefined(item, `${path}.${index}`));
  else if (value && value.constructor === Object) {
    Object.entries(value).forEach(([key, item]) => assertNoUndefined(item, `${path}.${key}`));
  }
}

function setPath(document, path, value) {
  const keys = path.split(".");
  const last = keys.pop();
  let target = document;
  for (const key of keys) {
    target[key] ??= {};
    target = target[key];
  }
  if (value && value.constructor.name === "ArrayUnionTransform") {
    target[last] = [...new Set([...(target[last] ?? []), ...value.elements])];
  } else if (value && value.constructor.name === "NumericIncrementTransform") {
    target[last] = (target[last] ?? 0) + value.operand;
  } else {
    target[last] = structuredClone(value);
  }
}

function applyWrite({ ref, kind, value }) {
  assertNoUndefined(kind === "update"
    ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, item?.elements ?? item]))
    : value);
  if (kind === "set") {
    store.set(ref.path, structuredClone(value));
  } else if (kind === "merge") {
    store.set(ref.path, { ...(store.get(ref.path) ?? {}), ...structuredClone(value) });
  } else {
    const document = structuredClone(store.get(ref.path));
    for (const [path, item] of Object.entries(value)) setPath(document, path, item);
    store.set(ref.path, document);
  }
  // Only the order document itself: since JPOS 2.0.12 a payment also writes an
  // invoice snapshot under it (pos_orders/{id}/invoice_snapshots), which has no command.
  if (isOrderDocument(ref.path)) {
    if (unmirroredWrites > 0 && !allowTwoWritesPerCommand) writeWithoutCommand = true;
    unmirroredWrites += 1;
  }
}

const isOrderDocument = (path) => path.startsWith("pos_orders/") && path.split("/").length === 2;

function snapshotOf(ref) {
  const value = store.get(ref.path);
  return {
    exists: value !== undefined,
    id: ref.id,
    ref,
    data: () => (value === undefined ? undefined : structuredClone(value)),
    get: (field) => (value === undefined ? undefined : structuredClone(readPath(value, field))),
  };
}

class Ref {
  constructor(path) {
    this.path = path;
    this.id = path.split("/").pop();
  }

  async get() {
    return snapshotOf(this);
  }

  collection(name) {
    return new Query(`${this.path}/${name}`);
  }

  async update(value) {
    applyWrite({ ref: this, kind: "update", value });
  }

  async create(value) {
    if (store.has(this.path)) throw Object.assign(new Error("Document already exists"), { code: 6 });
    applyWrite({ ref: this, kind: "set", value });
  }
}

const readPath = (document, path) => path.split(".").reduce((value, key) => value?.[key], document);

class Query {
  constructor(collection, parts = {}) {
    this.collection = collection;
    this.parts = { filters: [], ...parts };
  }

  with(parts) {
    return new Query(this.collection, { ...this.parts, ...parts });
  }

  doc(id) {
    return new Ref(`${this.collection}/${id}`);
  }

  where(field, operator, expected) {
    const matches = (value) => {
      if (operator === "array-contains") return Array.isArray(value) && value.includes(expected);
      if (operator === "==") return value === expected;
      if (value === undefined || value === null) return false;
      if (operator === "<=") return value <= expected;
      if (operator === "<") return value < expected;
      if (operator === ">=") return value >= expected;
      throw new Error(`Unsupported operator ${operator}`);
    };
    const filter = (document) => matches(readPath(document, field));
    return this.with({ filters: [...this.parts.filters, filter] });
  }

  orderBy(field) {
    return this.with({ orderField: field });
  }

  limit(count) {
    return this.with({ limitCount: count });
  }

  startAfter(snapshot) {
    return this.with({ afterId: snapshot.id });
  }

  async get() {
    const { filters, orderField, limitCount, afterId } = this.parts;
    let rows = [...store.entries()]
      .filter(([path]) => path.startsWith(`${this.collection}/`) &&
        !path.slice(this.collection.length + 1).includes("/"))
      .filter(([, document]) => filters.every((filter) => filter(document)));
    if (orderField) {
      rows.sort(([, a], [, b]) => String(readPath(a, orderField)).localeCompare(String(readPath(b, orderField))));
    }
    if (afterId) {
      const index = rows.findIndex(([path]) => path.endsWith(`/${afterId}`));
      rows = rows.slice(index + 1);
    }
    if (limitCount) rows = rows.slice(0, limitCount);
    const docs = rows.map(([path]) => snapshotOf(new Ref(path)));
    return { docs, empty: docs.length === 0, size: docs.length };
  }
}

function fakePayOS() {
  const find = (idOrCode) => [...payos.links.values()].find(
    (link) => link.id === idOrCode || link.orderCode === idOrCode,
  );
  return {
    webhooks: { verify: async (body) => body.data },
    paymentRequests: {
      create: async (request) => {
        if (payos.createError) throw payos.createError;
        payos.links.set(request.orderCode, {
          id: `link-${request.orderCode}`,
          orderCode: request.orderCode,
          status: "PENDING",
          amount: request.amount,
          amountPaid: 0,
          transactions: [],
        });
        // The cashier may act while PayOS is still creating the QR.
        if (payos.whileCreating) await payos.whileCreating();
        return {
          bin: "970422",
          accountNumber: "0123456789",
          accountName: "CONG TY GIA",
          amount: request.amount,
          description: request.description,
          orderCode: request.orderCode,
          currency: "VND",
          paymentLinkId: `link-${request.orderCode}`,
          status: "PENDING",
          expiredAt: request.expiredAt,
          checkoutUrl: `https://pay.example.test/${request.orderCode}`,
          qrCode: payos.noQr ? "" : `qr-${request.orderCode}`,
        };
      },
      get: async (orderCode) => {
        if (payos.getError) throw payos.getError;
        return structuredClone(find(orderCode));
      },
      cancel: async (idOrCode) => {
        if (payos.cancelError) throw payos.cancelError;
        const link = find(idOrCode);
        if (link.status !== "PAID") link.status = "CANCELLED";
        return structuredClone(link);
      },
    },
  };
}

function reset() {
  scenarioCount += 1;
  const number = String(scenarioCount).padStart(4, "0");
  orderId = `ORD-179430000${number}-QR${number}`;
  clockMs = START;
  steps = [];
  initial = null;
  unmirroredWrites = 0;
  writeWithoutCommand = false;
  allowTwoWritesPerCommand = false;
  stopAfterOperation = null;
  stopped = false;
  payos = { links: new Map() };
  hk = { orders: new Map(), script: {}, calls: [], created: 0 };
  store = new Map([
    ["jpos_products/vé", { goodsName: "Vé test", price: 222, afterTaxPrice: 222, taxRate: 8, taxRateType: 1, category: 0 }],
    ["jpos_products/combo", {
      goodsName: "Vé combo", price: 90000, afterTaxPrice: 100000, taxRate: 10, taxRateType: 1, category: 1, ticketsPerUnit: 1,
    }],
    ["jpos_products/nước", { goodsName: "Nước giả", price: 15, afterTaxPrice: 15, taxRate: 8, taxRateType: 1, category: 0 }],
  ]);
  saveVouchers();
}

// JPULSE marketing campaigns, their codes, and the store settings that map each
// campaign to a product (pos_voucher_campaign_settings).
const CAMPAIGNS = {
  "c-free": { name: "Tặng vé giả", rewardValue: 0, productId: "vé" },
  "c-item": { name: "Tặng combo giả", rewardValue: 0, productId: "combo" },
  "c-pct10": { name: "Giảm 10% giả", rewardValue: 10, productId: "nước" },
  "c-pct20": { name: "Giảm 20% giả", rewardValue: 20, productId: "combo" },
};
const VOUCHER_CODES = [
  ["FREE-0001", "c-free", "FREE_TICKET", "AVAILABLE"],
  ["FREE-0002", "c-free", "FREE_TICKET", "DISTRIBUTED"],
  ["ITEM-0001", "c-item", "FREE_ITEM", "DISTRIBUTED"],
  ["PCT10-0001", "c-pct10", "DISCOUNT_PERCENT", "AVAILABLE"],
  ["PCT20-0001", "c-pct20", "DISCOUNT_PERCENT", "DISTRIBUTED"],
];

function saveVouchers() {
  for (const [id, campaign] of Object.entries(CAMPAIGNS)) {
    store.set(`marketing_voucher_campaigns/${id}`, {
      name: campaign.name,
      status: "ACTIVE",
      valid_from: "2026-11-01",
      valid_to: "2026-12-31",
      reward_value: campaign.rewardValue,
      is_deleted: false,
      code_counts: { available: 10, distributed: 10, used: 0 },
      revision: 1,
    });
    store.set(`pos_voucher_campaign_settings/${WAREHOUSE}__${id}`, {
      enabled: true,
      is_deleted: false,
      product_id: campaign.productId,
      quantity: 1,
    });
  }
  for (const [code, campaignId, rewardType, status] of VOUCHER_CODES) {
    store.set(`marketing_voucher_codes/${code}`, {
      campaign_id: campaignId,
      campaign_name: CAMPAIGNS[campaignId].name,
      reward_type: rewardType,
      // The percent codes carry no value of their own and take the campaign's.
      ...(rewardType === "DISCOUNT_PERCENT" ? {} : { reward_value: 0 }),
      status,
      is_deleted: false,
      revision: 1,
    });
  }
}

const redemptions = () => Object.fromEntries([...store]
  .filter(([path]) => path.startsWith("pos_voucher_redemptions/"))
  .map(([path, document]) => [path.split("/")[1], structuredClone(document)]));

function saveFixedTransferSettings(overrides = {}) {
  store.set(`pos_payment_settings/${DEVICE}`, {
    deviceId: DEVICE,
    warehouseId: WAREHOUSE,
    enabled: true,
    fixedTransferOnly: false,
    bankBin: "970436",
    accountNumber: "ABC123456",
    accountName: "CONG TY GIA & CO",
    version: 3,
    updatedAt: "2026-11-01T00:00:00.000Z",
    updatedByUid: "admin",
    ...overrides,
  });
}

const orderPath = () => `pos_orders/${orderId}`;
const order = () => structuredClone(store.get(orderPath()));
const reference = () => ({ localOrderId: orderId });
const currentCode = () => order().paymentDetails.currentOrderCode;
const input = (overrides = {}) => ({
  localOrderId: orderId,
  shopId: SHOP,
  warehouseId: WAREHOUSE,
  deviceId: DEVICE,
  items: [{ goodsId: "vé", quantity: 1 }],
  voucherCodes: [],
  ...overrides,
});
const unavailable = () => new ConnectionError("PayOS is down");

const create = (overrides) => createPayOSPaymentForUser(USER, input(overrides), WAREHOUSE);
const reconcile = (action) => handlePayOSReconciliation(USER, device, action, reference());

function markPaidAtPayOS(orderCode) {
  const link = payos.links.get(orderCode);
  link.status = "PAID";
  link.amountPaid = link.amount;
  link.transactions = [{ reference: `REF${orderCode}`, transactionDateTime: "2026-11-09 09:05:00" }];
  return link;
}

async function webhook(orderCode) {
  const link = markPaidAtPayOS(orderCode);
  const response = {
    on() { return this; },
    setHeader() {},
    getHeader() {},
    set() { return this; },
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await payosWebhook({
    method: "POST",
    headers: {},
    get: () => undefined,
    header: () => undefined,
    body: {
      data: {
        code: "00",
        desc: "success",
        orderCode,
        amount: link.amount,
        currency: "VND",
        paymentLinkId: link.id,
        reference: `REF${orderCode}`,
        transactionDateTime: "2026-11-09 09:05:00",
      },
    },
  }, response);
  assert.equal(response.code, 200);
}

/** Start the recording from the order as it is now, for states only old code can produce. */
function restartRecording() {
  initial = order();
  steps = [];
  unmirroredWrites = 0;
}

function scenario(name, body, expectedOperations) {
  test(name, async () => {
    reset();
    await body();
    assert.equal(writeWithoutCommand, false, "an order write was not followed by a shadow command");
    assert.equal(unmirroredWrites, 0, "the last order write has no shadow command");
    assert.deepEqual(steps.at(-1).documentAfter, order());
    assert.deepEqual(steps.map((step) => step.command.operation ?? step.path), expectedOperations);
    recordings.push({ name, orderId, initial, steps });
  });
}

// A fake 鲸舰 (Jingjianx) in memory: hkApiService posts its signed requests to
// HK_BASE_URL. By default an order is created, paid and then reported paid; a
// scenario scripts other answers with hk.script[action] = [answer, ...].
const HK_BASE_URL = "https://hk.example.test";

function hkDefault(action, body) {
  if (action === "order_create") {
    hk.created += 1;
    const orderNumber = `O-FAKE-${String(hk.created).padStart(4, "0")}`;
    hk.orders.set(orderNumber, { paid: false });
    const actualPayment = hk.actualPayment ?? 0;
    return { json: { success: true, code: 0, msg: "", data: { orderNumber, totalAmount: actualPayment, discountAmount: 0, actualPayment } } };
  }
  if (action === "order_pay") {
    const remote = hk.orders.get(body.OrderNumber);
    if (remote) remote.paid = true;
    return { json: { success: Boolean(remote), code: remote ? 0 : 404, msg: remote ? "" : "order not found", data: { orderNumber: body.OrderNumber } } };
  }
  if (action === "order_pay_query") {
    if (!hk.orders.has(body.OrderNumber)) {
      return { json: { success: false, code: 2001, msg: "Thông tin đặt hàng thanh toán không tồn tại", data: null } };
    }
    const paid = hk.orders.get(body.OrderNumber).paid === true;
    return {
      json: {
        success: true,
        code: 0,
        msg: "",
        // OpenAPI payStatus: 0 to be paid, 1 paying, 2 paid, 3 payment failed, 4 cancelled, 5 refunded.
        data: { orderNumber: body.OrderNumber, payStatus: paid ? 2 : 0, payStatusDesc: paid ? "paid" : "to be paid" },
      },
    };
  }
  throw new Error(`The fake 鲸舰 has no ${action}`);
}

async function hkFetch(init) {
  const envelope = JSON.parse(init.body);
  const body = JSON.parse(envelope.body);
  hk.calls.push({ action: envelope.action, body });
  const scripted = hk.script[envelope.action]?.shift();
  const answer = scripted ? await scripted(body) : hkDefault(envelope.action, body);
  return new Response(JSON.stringify(answer.json ?? {}), {
    status: answer.status ?? 200,
    statusText: answer.statusText ?? "",
  });
}

const savedFetch = global.fetch;
const savedSession = auth.getPosAuthSession;
const savedGetPayOS = payosService.getPayOS;
const savedLoadPackage = memberPackageService.loadRemoteMemberPackage;
const savedDb = { collection: db.collection, runTransaction: db.runTransaction, getAll: db.getAll };

test.before(() => {
  global.Date = FakeDate;
  process.env.SHADOW_BACKEND_URL = "https://api.example.test";
  process.env.SHADOW_STORE_TOKENS = JSON.stringify({ [WAREHOUSE]: "t".repeat(43) });
  process.env.PAYOS_RETURN_URL ??= "https://return.example.test";
  db.collection = (name) => new Query(name);
  db.getAll = (...refs) => Promise.all(refs.map((ref) => ref.get()));
  db.runTransaction = async (work) => {
    if (stopped) throw new Error("the instance stopped");
    const writes = [];
    const result = await work({
      get: (ref) => ref.get(),
      getAll: (...refs) => Promise.all(refs.map((ref) => ref.get())),
      set: (ref, value, options) => writes.push({ ref, kind: options?.merge ? "merge" : "set", value }),
      create: (ref, value) => writes.push({ ref, kind: "set", value }),
      update: (ref, value) => writes.push({ ref, kind: "update", value }),
    });
    writes.forEach(applyWrite);
    return result;
  };
  auth.getPosAuthSession = async () => ({
    user: { employee_id: "E1", full_name: OPERATOR_NAME },
    warehouses: [{ id: WAREHOUSE, code: WAREHOUSE_CODE }],
    permissions: { global: { "*": true } },
  });
  payosService.getPayOS = fakePayOS;
  // The member packages 鲸舰 sells, as loadRemoteMemberPackage maps them.
  memberPackageService.loadRemoteMemberPackage = async (uid, goodsId) => {
    const selected = MEMBER_PACKAGES[goodsId];
    if (!selected) throw new MemberRemoteApiError("setmeal_getsellgoods", null, "Gói thành viên không còn mở bán.");
    return structuredClone(selected);
  };
  process.env.HK_API_BASE_URL = HK_BASE_URL;
  process.env.HK_API_APP_ID = "app-fake";
  process.env.HK_API_KEY = "key-fake";
  global.fetch = async (url, init) => {
    if (String(url).startsWith(HK_BASE_URL)) return hkFetch(init);
    const command = JSON.parse(init.body);
    assert.equal(init.headers["X-Store-Token"], "t".repeat(43));
    steps.push({
      path: new URL(url).pathname.split("/").pop(),
      command,
      documentAfter: structuredClone(store.get(`pos_orders/${command.localOrderId}`)),
      redemptionsAfter: redemptions(),
    });
    unmirroredWrites = 0;
    if (stopAfterOperation && command.operation === stopAfterOperation) stopped = true;
    return new Response(JSON.stringify({ result: "applied", reason: null }), { status: 200 });
  };
});

test.after(() => {
  global.Date = RealDate;
  global.fetch = savedFetch;
  auth.getPosAuthSession = savedSession;
  payosService.getPayOS = savedGetPayOS;
  memberPackageService.loadRemoteMemberPackage = savedLoadPackage;
  Object.assign(db, savedDb);
  delete process.env.SHADOW_BACKEND_URL;
  delete process.env.SHADOW_STORE_TOKENS;
  delete process.env.HK_API_BASE_URL;
  delete process.env.HK_API_APP_ID;
  delete process.env.HK_API_KEY;
  if (process.env.SHADOW_FIXTURE_OUT) {
    fs.writeFileSync(
      process.env.SHADOW_FIXTURE_OUT,
      `${JSON.stringify({ warehouseId: WAREHOUSE, scenarios: recordings }, null, 1)}\n`,
    );
  }
});

scenario("a QR paid by webhook", async () => {
  await create();
  await createPaymentWatch(USER, device, orderId);
  tick(MINUTE);
  await webhook(currentCode());
}, ["qr-stage", "payos-reserve", "payos-link", "payment-watch", "payos-paid"]);

scenario("a QR paid after JPULSE cancelled the order", async () => {
  await create();
  tick(MINUTE);
  // be-wms cancels the unpaid order; that write belongs to the JPULSE shadow, not to this recording.
  const cancelledAt = new Date().toISOString();
  store.set(orderPath(), {
    ...order(),
    status: "CANCELLED",
    paymentStatus: "DRAFT",
    syncStatus: "CANCELLED",
    syncOperationId: null,
    cancellationOperationId: "cancel-0001",
    cancelledAt,
    cancelledBy: "jpulse-user",
    cancelReason: "Khách đổi ý",
    version: (order().version ?? 0) + 1,
    updatedAt: cancelledAt,
  });
  restartRecording();
  tick(MINUTE);
  await webhook(currentCode());
  // Since JPOS 2.0.8 the late payment is kept on the attempt, which stays cancelled, and so does the order.
  assert.equal(order().status, "CANCELLED");
  const attempt = order().paymentDetails.attempts.find((item) => item.orderCode === currentCode());
  assert.equal(attempt.status, "CANCELLED");
  assert.equal(attempt.latePaymentAfterCancellation, true);
}, ["payos-paid"]);

scenario("a member and several lines, paid after a status check", async () => {
  await create({
    uid: "m1",
    member: { uid: "m1", memberCode: null, fullName: "Khách giả", phone: "0900000000", levelName: "Bạc" },
    items: [{ goodsId: "vé", quantity: 3 }, { goodsId: "combo", quantity: 2 }],
  });
  tick(MINUTE);
  markPaidAtPayOS(currentCode());
  await getPayOSPaymentStatusForUser(USER, reference(), WAREHOUSE);
}, ["qr-stage", "payos-reserve", "payos-link", "payos-paid"]);

scenario("a QR over a cash draft that was prepared first", async () => {
  await preparePosOrderForUser(USER, input());
  tick(MINUTE);
  await create({ items: [{ goodsId: "combo", quantity: 1 }] });
  tick(MINUTE);
  await webhook(currentCode());
}, ["prepare", "qr-stage", "payos-reserve", "payos-link", "payos-paid"]);

scenario("a QR cancelled at the POS, PayOS confirms", async () => {
  await create();
  tick(MINUTE);
  await cancelPayOSPaymentForUser(USER, reference(), WAREHOUSE);
}, ["qr-stage", "payos-reserve", "payos-link", "payos-status"]);

scenario("a QR cancelled while PayOS cannot be reached", async () => {
  await create();
  tick(MINUTE);
  payos.getError = unavailable();
  await cancelPayOSPaymentForUser(USER, reference(), WAREHOUSE);
}, ["qr-stage", "payos-reserve", "payos-link", "payos-local-cancel"]);

scenario("a QR whose cancellation request fails", async () => {
  await create();
  tick(MINUTE);
  payos.cancelError = unavailable();
  await cancelPayOSPaymentForUser(USER, reference(), WAREHOUSE);
}, ["qr-stage", "payos-reserve", "payos-link", "payos-local-cancel"]);

scenario("the cashier cancels while PayOS is creating the QR", async () => {
  payos.whileCreating = async () => {
    payos.whileCreating = null;
    await cancelPayOSPaymentForUser(USER, reference(), WAREHOUSE);
  };
  await create();
}, ["qr-stage", "payos-reserve", "payos-status"]);

scenario("a status check that cannot reach PayOS, then a processing payment", async () => {
  await create();
  tick(MINUTE);
  payos.getError = new Error("network down");
  await assert.rejects(getPayOSPaymentStatusForUser(USER, reference(), WAREHOUSE));
  tick(MINUTE);
  payos.getError = null;
  await getPayOSPaymentStatusForUser(USER, reference(), WAREHOUSE);
  tick(MINUTE);
  payos.links.get(currentCode()).status = "PROCESSING";
  await handlePayOSPaymentTimeoutForUser(USER, reference(), WAREHOUSE);
}, ["qr-stage", "payos-reserve", "payos-link", "payos-connection-error", "payos-status", "payos-status"]);

scenario("the display window ends and the same QR is shown again", async () => {
  await create();
  tick(6 * MINUTE);
  await resumePayOSPaymentForUser(USER, reference(), WAREHOUSE);
  tick(MINUTE);
  await webhook(currentCode());
}, ["qr-stage", "payos-reserve", "payos-link", "payos-resume", "payos-paid"]);

scenario("the QR expires and a new one is created", async () => {
  await create();
  const first = currentCode();
  tick(16 * MINUTE);
  payos.links.get(first).status = "EXPIRED";
  await recreatePayOSPaymentForUser(USER, reference(), WAREHOUSE);
  assert.notEqual(currentCode(), first);
  tick(MINUTE);
  await webhook(currentCode());
}, ["qr-stage", "payos-reserve", "payos-link", "payos-status", "payos-reserve", "payos-link", "payos-paid"]);

scenario("an older QR is paid after a new one replaced it", async () => {
  await create();
  const first = currentCode();
  tick(MINUTE);
  await cancelPayOSPaymentForUser(USER, reference(), WAREHOUSE);
  tick(MINUTE);
  await recreatePayOSPaymentForUser(USER, reference(), WAREHOUSE);
  tick(MINUTE);
  await webhook(first);
}, [
  "qr-stage", "payos-reserve", "payos-link", "payos-status",
  "payos-reserve", "payos-link", "payos-paid", "payos-status",
]);

scenario("manual confirmation, failed checks, a warning, then PayOS confirms", async () => {
  await create();
  tick(MINUTE);
  await confirmPayOSPaymentManuallyForUser(USER, reference(), WAREHOUSE);
  tick(6 * MINUTE);
  await reconcile("reconcile-check");
  tick(MINUTE);
  await reconcile("reconcile-ack");
  tick(MINUTE);
  payos.getError = unavailable();
  await reconcile("reconcile-check");
  tick(MINUTE);
  payos.getError = null;
  markPaidAtPayOS(order().paymentDetails.currentOrderCode);
  await reconcile("reconcile-check");
}, [
  "qr-stage", "payos-reserve", "payos-link", "payos-manual-confirm",
  "payos-reconcile-retry", "payos-reconcile-ack", "payos-reconcile-retry", "payos-paid",
]);

scenario("manual confirmation after the QR was cancelled, checked by the schedule", async () => {
  await create();
  tick(MINUTE);
  await cancelPayOSPaymentForUser(USER, reference(), WAREHOUSE);
  tick(MINUTE);
  await confirmPayOSPaymentManuallyForUser(USER, reference(), WAREHOUSE);
  tick(6 * MINUTE);
  await reconcilePendingPayOSPayments.run({});
}, ["qr-stage", "payos-reserve", "payos-link", "payos-status", "payos-manual-confirm", "payos-reconcile-retry"]);

scenario("a webhook arrives after manual confirmation", async () => {
  await create();
  tick(MINUTE);
  await confirmPayOSPaymentManuallyForUser(USER, reference(), WAREHOUSE);
  tick(MINUTE);
  await webhook(currentCode());
}, ["qr-stage", "payos-reserve", "payos-link", "payos-manual-confirm", "payos-paid"]);

scenario("an old manual confirmation gets its reconciliation schedule", async () => {
  await create();
  await confirmPayOSPaymentManuallyForUser(USER, reference(), WAREHOUSE);
  const legacy = order();
  delete legacy.payosReconciliation;
  store.set(orderPath(), legacy);
  restartRecording();
  tick(MINUTE);
  await reconcile("reconcile-list");
}, ["payos-reconcile-init"]);

const nextCheckAfter = (since) => Date.parse(order().payosReconciliation.nextCheckAt) - since;

scenario("a manual confirmation is checked less often after an hour and no more after 24 hours", async () => {
  await create();
  await confirmPayOSPaymentManuallyForUser(USER, reference(), WAREHOUSE);
  const paidAt = Date.parse(order().paidAt);
  tick(6 * MINUTE);
  await reconcilePendingPayOSPayments.run({});
  assert.equal(nextCheckAfter(Date.parse(order().updatedAt)), MINUTE);
  tick(2 * 60 * MINUTE);
  await reconcilePendingPayOSPayments.run({});
  assert.equal(nextCheckAfter(Date.parse(order().updatedAt)), 5 * MINUTE);
  // The next check would fall after the deadline: this one is the last.
  clockMs = paidAt + 24 * 60 * MINUTE - 3 * MINUTE;
  await reconcilePendingPayOSPayments.run({});
  assert.equal(order().payosReconciliation.nextCheckAt, null);
  const last = order();
  clockMs = paidAt + 24 * 60 * MINUTE + MINUTE;
  await reconcile("reconcile-check");
  await reconcilePendingPayOSPayments.run({});
  assert.deepEqual(order(), last);
}, [
  "qr-stage", "payos-reserve", "payos-link", "payos-manual-confirm",
  "payos-reconcile-retry", "payos-reconcile-retry", "payos-reconcile-retry",
]);

scenario("a manual confirmation the schedule could not check within 24 hours", async () => {
  await create();
  await confirmPayOSPaymentManuallyForUser(USER, reference(), WAREHOUSE);
  const { updatedAt } = order();
  tick(25 * 60 * MINUTE);
  await reconcilePendingPayOSPayments.run({});
  // Only the next check is dropped: the order keeps its updatedAt and no check is recorded.
  assert.equal(order().payosReconciliation.nextCheckAt, null);
  assert.equal(order().payosReconciliation.lastCheckedAt, undefined);
  assert.equal(order().updatedAt, updatedAt);
}, ["qr-stage", "payos-reserve", "payos-link", "payos-manual-confirm", "payos-reconcile-retry"]);

scenario("an old manual confirmation older than 24 hours gets a schedule that is already over", async () => {
  await create();
  await confirmPayOSPaymentManuallyForUser(USER, reference(), WAREHOUSE);
  const legacy = order();
  delete legacy.payosReconciliation;
  store.set(orderPath(), legacy);
  restartRecording();
  tick(25 * 60 * MINUTE);
  await reconcile("reconcile-ack");
  assert.equal(order().payosReconciliation.nextCheckAt, null);
}, ["payos-reconcile-init", "payos-reconcile-ack"]);

scenario("an old manual confirmation without paidAt is dated by the confirmation", async () => {
  await create();
  await confirmPayOSPaymentManuallyForUser(USER, reference(), WAREHOUSE);
  const legacy = order();
  delete legacy.payosReconciliation;
  store.set(orderPath(), { ...legacy, paidAt: "unknown" });
  restartRecording();
  tick(10 * MINUTE);
  await reconcile("reconcile-check");
  tick(MINUTE);
  markPaidAtPayOS(currentCode());
  await reconcile("reconcile-check");
}, ["payos-reconcile-retry", "payos-paid"]);

scenario("the schedule drops the check of a verified order", async () => {
  await create();
  await webhook(currentCode());
  store.set(orderPath(), {
    ...order(),
    payosReconciliation: { dueAt: "2026-11-09T01:00:00.000Z", nextCheckAt: "2026-11-09T01:00:00.000Z" },
  });
  restartRecording();
  tick(MINUTE);
  await reconcilePendingPayOSPayments.run({});
}, ["payos-reconcile-clear"]);

scenario("PayOS cannot create the QR: fixed account, confirmed by hand", async () => {
  saveFixedTransferSettings();
  payos.createError = unavailable();
  await create();
  tick(MINUTE);
  await confirmPayOSPaymentManuallyForUser(USER, reference(), WAREHOUSE);
}, ["qr-stage", "payos-reserve", "payos-failed", "fixed-activate", "fixed-confirm"]);

scenario("PayOS returns no QR: fixed account, then cancelled", async () => {
  saveFixedTransferSettings();
  payos.noQr = true;
  await create();
  tick(MINUTE);
  await cancelPayOSPaymentForUser(USER, reference(), WAREHOUSE);
}, ["qr-stage", "payos-reserve", "payos-link", "payos-status", "fixed-activate", "fixed-cancel"]);

scenario("a store that only uses its fixed account", async () => {
  saveFixedTransferSettings({ fixedTransferOnly: true, accountName: "Nguyễn Văn A ~ (Cty)" });
  await create({ items: [{ goodsId: "combo", quantity: 2 }] });
  tick(MINUTE);
  await confirmPayOSPaymentManuallyForUser(USER, reference(), WAREHOUSE);
}, ["qr-stage", "fixed-activate", "fixed-confirm"]);

scenario("a cancelled QR, then the customer pays cash", async () => {
  await create();
  tick(MINUTE);
  await cancelPayOSPaymentForUser(USER, reference(), WAREHOUSE);
  tick(MINUTE);
  await checkoutPosOrderForUser(USER, { ...input(), paymentMethodId: "CASH" });
}, ["qr-stage", "payos-reserve", "payos-link", "payos-status", "checkout"]);

// --- Vouchers (round 3). Prices: vé 222, combo 100000, nước 15. ---

const cash = (overrides) => checkoutPosOrderForUser(USER, { ...input(overrides), paymentMethodId: "CASH" });

scenario("cash: a free ticket voucher", async () => {
  await cash({ items: [{ goodsId: "vé", quantity: 2 }], voucherCodes: ["free-0001"] });
}, ["checkout"]);

scenario("cash over a prepared draft: a free item and a percent rounded half up", async () => {
  // 10% of 45 is 4.5: JavaScript rounds it to 5.
  const order = { items: [{ goodsId: "nước", quantity: 3 }, { goodsId: "combo", quantity: 1 }], voucherCodes: ["ITEM-0001", "PCT10-0001"] };
  await preparePosOrderForUser(USER, input(order));
  tick(MINUTE);
  await cash(order);
}, ["prepare", "checkout"]);

scenario("cash: two free tickets cover the whole order", async () => {
  await cash({ items: [{ goodsId: "vé", quantity: 2 }], voucherCodes: ["FREE-0001", "FREE-0002"] });
}, ["checkout"]);

scenario("QR with a percent voucher, paid by webhook", async () => {
  await create({ items: [{ goodsId: "vé", quantity: 2 }, { goodsId: "combo", quantity: 1 }], voucherCodes: ["PCT20-0001"] });
  tick(MINUTE);
  await webhook(currentCode());
}, ["qr-stage", "payos-reserve", "payos-link", "payos-paid"]);

scenario("QR with a free ticket and a percent voucher, paid after a status check", async () => {
  await create({
    items: [{ goodsId: "vé", quantity: 2 }, { goodsId: "combo", quantity: 1 }],
    voucherCodes: ["FREE-0002", "PCT20-0001"],
  });
  tick(MINUTE);
  markPaidAtPayOS(currentCode());
  await getPayOSPaymentStatusForUser(USER, reference(), WAREHOUSE);
}, ["qr-stage", "payos-reserve", "payos-link", "payos-paid"]);

scenario("QR with a voucher cancelled at the POS, then paid in cash", async () => {
  const order = { items: [{ goodsId: "vé", quantity: 2 }], voucherCodes: ["FREE-0001"] };
  await create(order);
  tick(MINUTE);
  await cancelPayOSPaymentForUser(USER, reference(), WAREHOUSE);
  tick(MINUTE);
  await cash(order);
}, ["qr-stage", "payos-reserve", "payos-link", "payos-status", "checkout"]);

scenario("QR with a voucher, PayOS unreachable: released at the POS", async () => {
  await create({ items: [{ goodsId: "vé", quantity: 2 }], voucherCodes: ["FREE-0002"] });
  tick(MINUTE);
  payos.getError = unavailable();
  await cancelPayOSPaymentForUser(USER, reference(), WAREHOUSE);
}, ["qr-stage", "payos-reserve", "payos-link", "payos-local-cancel"]);

scenario("QR with a voucher confirmed by hand", async () => {
  await create({ items: [{ goodsId: "combo", quantity: 2 }], voucherCodes: ["ITEM-0001"] });
  tick(MINUTE);
  await confirmPayOSPaymentManuallyForUser(USER, reference(), WAREHOUSE);
}, ["qr-stage", "payos-reserve", "payos-link", "payos-manual-confirm"]);

scenario("QR with a voucher expires, the new QR is paid", async () => {
  // The expiry releases the reservation, so the payment redeems the voucher afresh.
  await create({ items: [{ goodsId: "vé", quantity: 3 }], voucherCodes: ["FREE-0001"] });
  const first = currentCode();
  tick(16 * MINUTE);
  payos.links.get(first).status = "EXPIRED";
  await recreatePayOSPaymentForUser(USER, reference(), WAREHOUSE);
  tick(MINUTE);
  await webhook(currentCode());
}, ["qr-stage", "payos-reserve", "payos-link", "payos-status", "payos-reserve", "payos-link", "payos-paid"]);

scenario("fixed account with a voucher, confirmed by hand", async () => {
  saveFixedTransferSettings();
  payos.createError = unavailable();
  await create({ items: [{ goodsId: "vé", quantity: 2 }], voucherCodes: ["FREE-0001"] });
  tick(MINUTE);
  await confirmPayOSPaymentManuallyForUser(USER, reference(), WAREHOUSE);
}, ["qr-stage", "payos-reserve", "payos-failed", "fixed-activate", "fixed-confirm"]);

scenario("fixed account only, with a voucher, cancelled", async () => {
  saveFixedTransferSettings({ fixedTransferOnly: true });
  await create({ items: [{ goodsId: "vé", quantity: 2 }], voucherCodes: ["FREE-0001"] });
  tick(MINUTE);
  await cancelPayOSPaymentForUser(USER, reference(), WAREHOUSE);
}, ["qr-stage", "fixed-activate", "fixed-cancel"]);

test("a retried transaction sends only what the committed run recorded", async () => {
  reset();
  const ref = { localOrderId: orderId, warehouseId: WAREHOUSE };
  const realRun = db.runTransaction;
  // The first run records a write and aborts; the run that commits writes nothing.
  db.runTransaction = async (work) => {
    await work({}).catch(() => undefined);
    return work({});
  };
  try {
    let runs = 0;
    await runShadowedTransaction("payos-status", async (transaction, recordShadow) => {
      runs += 1;
      if (runs === 1) {
        recordShadow(ref, { orderCode: 1 });
        throw new Error("contention");
      }
    });
  } finally {
    db.runTransaction = realRun;
  }
  assert.equal(steps.length, 0);
});

test("no command is sent when a transaction fails", async () => {
  reset();
  await assert.rejects(runShadowedTransaction("payos-status", async (transaction, recordShadow) => {
    recordShadow({ localOrderId: orderId, warehouseId: WAREHOUSE }, { orderCode: 1 });
    throw new Error("refused");
  }));
  assert.equal(steps.length, 0);
});

// --- The 鲸舰 synchronization after payment, and the invoice request token (round 4) ---
//
// Since JPOS 2.0.15 the order says whether order_create (hkCreateAttempted) and
// order_pay (remotePaymentAttemptedAt) were sent, before they are sent. When
// nobody knows what order_create did, a cashier links the 鲸舰 order by hand.

const snapshotOfValue = (value) => ({
  exists: value !== undefined,
  data: () => (value === undefined ? undefined : structuredClone(value)),
});

/**
 * Firestore runs onOrderLocalPaid after every order write; the fake store does
 * not. Run it for what `write` changes, as Firestore would after its last write.
 */
async function written(write) {
  const before = structuredClone(store.get(orderPath()));
  await write();
  await onOrderLocalPaid.run({ data: { before: snapshotOfValue(before), after: snapshotOfValue(order()) }, params: { orderId } });
}

/** The function instance stops right after it commits and reports `operation`: that run writes nothing more. */
async function stopAfter(operation, run) {
  stopAfterOperation = operation;
  await assert.rejects(run(), /the instance stopped/);
  stopAfterOperation = null;
  stopped = false;
}

const refused = (code, msg) => () => ({ json: { success: false, code, msg, data: null } });
const unreachable = () => { throw new TypeError("fetch failed"); };
const payStatus = (status, msg = "") => (body) => ({
  json: { success: true, code: 0, msg, data: { orderNumber: body.OrderNumber, payStatus: status } },
});
const NO_PAYMENT_RECORD = "Thông tin đặt hàng thanh toán không tồn tại";
// Since JPOS 2.0.10 a cash checkout completes in one write.
const plainCash = () => written(() => cash());
const retry = (overrides = {}) => retryPosOrderSyncForUser(USER, { ...reference(), ...overrides }, WAREHOUSE);
const runSchedule = () => retryFailedOrderSyncs.run({});
const hkActions = () => hk.calls.map((call) => call.action);
const syncedOrder = () => {
  const { status, syncStatus, paymentStatus, hkOrderNumber, version, sync } = order();
  return { status, syncStatus, paymentStatus, hkOrderNumber, version, sync };
};
/** An order written by JPOS before 2.0.15 does not say whether order_create was sent. */
function forgetCreateAttempt(changes = {}) {
  const old = { ...order(), ...changes };
  delete old.hkCreateAttempted;
  store.set(orderPath(), old);
  restartRecording();
}
const NEW_ORDER_SYNC = ["sync-claim", "sync-create-attempt", "sync-remote-order", "sync-pay-attempt", "sync-finish"];
const PAY_AGAIN = ["sync-claim", "sync-pay-attempt", "sync-finish"];
const NEEDS_MANUAL_CHECK = {
  retryCount: 5,
  lastError: "Cần đối chiếu với HK và nhập mã đơn HK đã xác minh trước khi đồng bộ lại.",
  syncedAt: null,
  requiresHkReconciliation: true,
};

scenario("cash, then synchronized to 鲸舰", async () => {
  await cash();
  assert.equal(order().hkCreateAttempted, false);
  const before = { exists: false };
  await onOrderLocalPaid.run({ data: { before, after: snapshotOfValue(order()) }, params: { orderId } });
  assert.deepEqual(hkActions(), ["order_create", "order_pay", "order_pay_query"]);
  // Without a voucher, 鲸舰 settles the full order with its own payment method.
  assert.deepEqual(hk.calls[1].body, { OrderNumber: "O-FAKE-0001", PayAmount: null });
  assert.deepEqual(syncedOrder(), {
    status: "SYNC_SUCCESS",
    syncStatus: "SYNC_SUCCESS",
    paymentStatus: "PAID",
    hkOrderNumber: "O-FAKE-0001",
    version: 5,
    sync: { retryCount: 0, lastError: null, syncedAt: order().updatedAt },
  });
  assert.equal(order().hkCreateAttempted, true);
  assert.equal(steps.at(-2).documentAfter.remotePaymentAttemptedAt, steps.at(-2).documentAfter.updatedAt);
}, ["checkout", ...NEW_ORDER_SYNC]);

scenario("a QR paid by webhook, then synchronized", async () => {
  await create();
  tick(MINUTE);
  await written(() => webhook(currentCode()));
  assert.equal(order().status, "SYNC_SUCCESS");
}, ["qr-stage", "payos-reserve", "payos-link", "payos-paid", ...NEW_ORDER_SYNC]);

scenario("a cash voucher order is paid at 鲸舰 for the amount 鲸舰 quotes", async () => {
  // Since JPOS 2.0.10 order_pay sends the actualPayment 鲸舰 quoted at order_create,
  // not the POS total after vouchers; the order keeps it as remoteActualPayment.
  hk.actualPayment = 333;
  await written(() => cash({ items: [{ goodsId: "vé", quantity: 2 }], voucherCodes: ["FREE-0001"] }));
  assert.deepEqual(hk.calls[1].body, { OrderNumber: "O-FAKE-0001", PayAmount: 333 });
  assert.equal(order().remoteActualPayment, 333);
  assert.equal(order().status, "SYNC_SUCCESS");
}, ["checkout", ...NEW_ORDER_SYNC]);

scenario("鲸舰 puts spaces around the order number", async () => {
  hk.script.order_create = [() => {
    hk.orders.set("O-FAKE-0007", { paid: false });
    return { json: { success: true, code: 0, msg: "", data: { orderNumber: "\u00a0 O-FAKE-0007 \n", actualPayment: "222" } } };
  }];
  await plainCash();
  assert.equal(order().hkOrderNumber, "O-FAKE-0007");
  assert.equal(order().remoteActualPayment, 222);
  assert.equal(order().status, "SYNC_SUCCESS");
}, ["checkout", ...NEW_ORDER_SYNC]);

scenario("鲸舰 refuses the order: a cashier checks it there and links the order number", async () => {
  hk.script.order_create = [refused(1001, "Goods not found")];
  await plainCash();
  assert.deepEqual(syncedOrder(), {
    status: "SYNC_FAILED",
    syncStatus: "SYNC_FAILED",
    paymentStatus: "PAID",
    hkOrderNumber: null,
    version: 3,
    sync: NEEDS_MANUAL_CHECK,
  });
  // Neither the schedule nor a plain retry sends order_create a second time.
  tick(6 * MINUTE);
  await written(runSchedule);
  assert.deepEqual(await retry(), { localOrderId: orderId, status: "SYNC_FAILED", queued: false });
  assert.equal(order().version, 3);
  tick(MINUTE);
  hk.orders.set("O-HAND-0001", { paid: false });
  await written(async () => {
    assert.equal((await retry({ hkOrderNumber: " O-HAND-0001 " })).queued, true);
    assert.deepEqual(order().sync, { retryCount: 0, lastError: null, syncedAt: null, requiresHkReconciliation: false });
  });
  assert.equal(order().hkOrderNumber, "O-HAND-0001");
  assert.deepEqual(hkActions(), ["order_create", "order_pay_query", "order_pay_query", "order_pay", "order_pay_query"]);
  // The success replaces the whole sync map, the flag included.
  assert.deepEqual(order().sync, { retryCount: 0, lastError: null, syncedAt: order().updatedAt });
}, ["checkout", "sync-claim", "sync-create-attempt", "sync-finish", "sync-retry", ...PAY_AGAIN]);

scenario("鲸舰 cannot be reached when the order is created; the linked order was already paid there", async () => {
  hk.script.order_create = [() => ({ status: 502, statusText: "Bad Gateway" })];
  await plainCash();
  assert.deepEqual(order().sync, NEEDS_MANUAL_CHECK);
  tick(MINUTE);
  hk.orders.set("O-HAND-0002", { paid: true });
  await written(() => retry({ hkOrderNumber: "O-HAND-0002" }));
  assert.equal(order().status, "SYNC_SUCCESS");
  assert.equal(order().remotePaymentAttemptedAt, undefined);
}, ["checkout", "sync-claim", "sync-create-attempt", "sync-finish", "sync-retry", "sync-claim", "sync-finish"]);

scenario("鲸舰 answers order_create without an order number", async () => {
  hk.script.order_create = [() => ({ json: { success: true, code: 0, msg: "", data: {} } })];
  await plainCash();
  assert.deepEqual(order().sync, NEEDS_MANUAL_CHECK);
}, ["checkout", "sync-claim", "sync-create-attempt", "sync-finish"]);

scenario("鲸舰 answers order_create with a blank order number", async () => {
  hk.script.order_create = [() => ({ json: { success: true, code: 0, msg: "", data: { orderNumber: "  " } } })];
  await plainCash();
  assert.equal(order().hkOrderNumber, null);
  assert.deepEqual(order().sync, NEEDS_MANUAL_CHECK);
}, ["checkout", "sync-claim", "sync-create-attempt", "sync-finish"]);

test("an HK order number that 鲸舰 does not confirm, or that another order has, is not linked", async () => {
  reset();
  hk.script.order_create = [unreachable];
  await plainCash();
  const before = order();
  const sent = steps.length;
  await assert.rejects(retry({ hkOrderNumber: "O-NONE" }), { code: "failed-precondition" });
  hk.orders.set("O-TAKEN", { paid: true });
  store.set("pos_orders/ORD-1794300000000-OTHER1", { localOrderId: "ORD-1794300000000-OTHER1", hkOrderNumber: "O-TAKEN" });
  await assert.rejects(retry({ hkOrderNumber: "O-TAKEN" }), { code: "already-exists" });
  await assert.rejects(retry({ hkOrderNumber: "O TAKEN" }), { code: "invalid-argument" });
  await assert.rejects(retryPosOrderSyncForUser(USER, reference(), "w2"), { code: "permission-denied" });
  assert.deepEqual(order(), before);
  assert.equal(steps.length, sent);
});

scenario("the payment fails at 鲸舰, the schedule queues the order again and it goes through", async () => {
  hk.script.order_pay = [refused(2001, "Pay failed")];
  await plainCash();
  assert.deepEqual(syncedOrder(), {
    status: "SYNC_FAILED",
    syncStatus: "SYNC_FAILED",
    paymentStatus: "PAID",
    hkOrderNumber: "O-FAKE-0001",
    version: 5,
    sync: { retryCount: 1, lastError: "order_pay thất bại: [2001] Pay failed", syncedAt: null },
  });
  tick(5 * MINUTE);
  await written(runSchedule);
  // The schedule keeps the count of failed tries; the success keeps it too.
  assert.deepEqual(order().sync, { retryCount: 1, lastError: null, syncedAt: order().updatedAt });
  assert.equal(order().status, "SYNC_SUCCESS");
}, ["checkout", ...NEW_ORDER_SYNC, "sync-requeue", ...PAY_AGAIN]);

scenario("the payment fails at 鲸舰, a cashier retries it by hand", async () => {
  hk.script.order_pay = [refused(2001, "Pay failed")];
  await plainCash();
  tick(MINUTE);
  await written(() => retry());
  // The order already exists at 鲸舰: the retry checks its payment first, then pays it.
  assert.deepEqual(hkActions().slice(3), ["order_pay_query", "order_pay", "order_pay_query"]);
  assert.deepEqual(order().sync, { retryCount: 0, lastError: null, syncedAt: order().updatedAt });
}, ["checkout", ...NEW_ORDER_SYNC, "sync-retry", ...PAY_AGAIN]);

scenario("the answer to order_pay is lost, the retry finds the order paid", async () => {
  hk.script.order_pay = [(body) => {
    hk.orders.get(body.OrderNumber).paid = true;
    throw new TypeError("fetch failed");
  }];
  await plainCash();
  assert.equal(order().sync.lastError, "fetch failed");
  tick(5 * MINUTE);
  await written(runSchedule);
  assert.deepEqual(hkActions().slice(2), ["order_pay_query"]);
  assert.equal(order().status, "SYNC_SUCCESS");
}, ["checkout", ...NEW_ORDER_SYNC, "sync-requeue", "sync-claim", "sync-finish"]);

scenario("a retry pays only when 鲸舰 says the order is to be paid or its payment failed", async () => {
  hk.script.order_pay = [unreachable];
  await plainCash();
  tick(MINUTE);
  // order_pay was sent, so a missing payment record no longer means "never paid".
  hk.script.order_pay_query = [refused(2001, NO_PAYMENT_RECORD)];
  await written(() => retry());
  assert.equal(order().sync.lastError, `HK chưa xác nhận đơn có thể thanh toán lại: ${NO_PAYMENT_RECORD}`);
  tick(MINUTE);
  hk.script.order_pay_query = [payStatus(1, "Paying")];
  await written(() => retry());
  assert.deepEqual(order().sync, {
    retryCount: 1, lastError: "HK chưa xác nhận đơn có thể thanh toán lại: Paying", syncedAt: null,
  });
  tick(MINUTE);
  hk.script.order_pay_query = [payStatus("3", "Payment failed")];
  await written(() => retry());
  assert.equal(order().status, "SYNC_SUCCESS");
}, [
  "checkout", ...NEW_ORDER_SYNC,
  "sync-retry", "sync-claim", "sync-finish",
  "sync-retry", "sync-claim", "sync-finish",
  "sync-retry", ...PAY_AGAIN,
]);

scenario("鲸舰 reports the payment although order_pay failed", async () => {
  hk.script.order_pay = [(body) => {
    hk.orders.get(body.OrderNumber).paid = true;
    return { json: { success: false, code: 3001, msg: "Already paid", data: null } };
  }];
  hk.script.order_pay_query = [payStatus("2")];
  await plainCash();
  assert.equal(order().status, "SYNC_SUCCESS");
}, ["checkout", ...NEW_ORDER_SYNC]);

scenario("鲸舰 accepts the payment but does not report it paid", async () => {
  hk.script.order_pay_query = [payStatus(1, "Processing")];
  await plainCash();
  assert.equal(order().sync.lastError, "order_pay_query chưa xác nhận đã thanh toán: Processing");
}, ["checkout", ...NEW_ORDER_SYNC]);

scenario("鲸舰 cannot be reached when the payment is checked", async () => {
  hk.script.order_pay_query = [unreachable];
  await plainCash();
  assert.equal(order().sync.lastError, "fetch failed");
  assert.equal(order().hkOrderNumber, "O-FAKE-0001");
}, ["checkout", ...NEW_ORDER_SYNC]);

scenario("鲸舰 cannot be reached when a retry checks the payment first", async () => {
  hk.script.order_pay = [refused(2001, "Pay failed")];
  await plainCash();
  tick(MINUTE);
  hk.script.order_pay_query = [unreachable];
  await written(() => retry());
  assert.deepEqual(order().sync, { retryCount: 1, lastError: "fetch failed", syncedAt: null });
}, ["checkout", ...NEW_ORDER_SYNC, "sync-retry", "sync-claim", "sync-finish"]);

// --- The function instance stops halfway (JPOS 2.0.15: the schedule recovers orders stuck in SYNCING) ---

scenario("the worker stops after it claims the order: nothing was sent, so the order is simply queued again", async () => {
  await stopAfter("sync-claim", plainCash);
  assert.equal(order().status, "SYNCING");
  tick(4 * MINUTE);
  await written(runSchedule);
  assert.equal(order().status, "SYNCING");
  tick(2 * MINUTE);
  await written(runSchedule);
  assert.equal(order().status, "SYNC_SUCCESS");
  assert.equal(hk.created, 1);
}, ["checkout", "sync-claim", "sync-requeue", ...NEW_ORDER_SYNC]);

scenario("the worker stops while 鲸舰 creates the order: a cashier has to check it there", async () => {
  await stopAfter("sync-create-attempt", plainCash);
  assert.equal(hk.created, 1);
  tick(6 * MINUTE);
  await written(runSchedule);
  assert.deepEqual(syncedOrder(), {
    status: "SYNC_FAILED",
    syncStatus: "SYNC_FAILED",
    paymentStatus: "PAID",
    hkOrderNumber: null,
    version: 3,
    sync: NEEDS_MANUAL_CHECK,
  });
  tick(MINUTE);
  await written(() => retry({ hkOrderNumber: "O-FAKE-0001" }));
  assert.equal(order().status, "SYNC_SUCCESS");
  assert.equal(hk.created, 1);
}, ["checkout", "sync-claim", "sync-create-attempt", "sync-requeue", "sync-retry", ...PAY_AGAIN]);

scenario("the worker stops before the payment: without a payment record at 鲸舰 the next run pays for the first time", async () => {
  await stopAfter("sync-remote-order", plainCash);
  tick(6 * MINUTE);
  hk.script.order_pay_query = [refused(2001, ` ${NO_PAYMENT_RECORD.toUpperCase().normalize("NFD")} `)];
  await written(runSchedule);
  assert.deepEqual(hkActions(), ["order_create", "order_pay_query", "order_pay", "order_pay_query"]);
  assert.equal(order().status, "SYNC_SUCCESS");
}, ["checkout", "sync-claim", "sync-create-attempt", "sync-remote-order", "sync-requeue", ...PAY_AGAIN]);

scenario("the worker stops before the payment, and 鲸舰 gives another error 2001", async () => {
  await stopAfter("sync-remote-order", plainCash);
  tick(6 * MINUTE);
  hk.script.order_pay_query = [refused(2001, "Store closed")];
  await written(runSchedule);
  assert.equal(order().sync.lastError, "HK chưa xác nhận đơn có thể thanh toán lại: Store closed");
}, ["checkout", "sync-claim", "sync-create-attempt", "sync-remote-order", "sync-requeue", "sync-claim", "sync-finish"]);

scenario("the worker stops while 鲸舰 takes the payment: the next run finds it paid", async () => {
  await stopAfter("sync-pay-attempt", plainCash);
  tick(6 * MINUTE);
  await written(runSchedule);
  assert.deepEqual(hkActions(), ["order_create", "order_pay", "order_pay_query", "order_pay_query"]);
  assert.equal(order().status, "SYNC_SUCCESS");
}, [
  "checkout", "sync-claim", "sync-create-attempt", "sync-remote-order", "sync-pay-attempt",
  "sync-requeue", "sync-claim", "sync-finish",
]);

scenario("the schedule recovers the order while its slow worker is still running", async () => {
  // 鲸舰 answers order_create after six minutes; by then the order belongs to nobody.
  hk.script.order_create = [async () => {
    tick(6 * MINUTE);
    await runSchedule();
    return { json: { success: true, code: 0, msg: "", data: { orderNumber: "O-LATE-0001", actualPayment: 222 } } };
  }];
  await plainCash();
  assert.deepEqual(hkActions(), ["order_create"]);
  assert.equal(order().hkOrderNumber, null);
  assert.deepEqual(order().sync, NEEDS_MANUAL_CHECK);
}, ["checkout", "sync-claim", "sync-create-attempt", "sync-requeue"]);

// --- Orders written by JPOS before 2.0.15: nothing says whether order_create was sent ---

scenario("an old paid order is tracked when the trigger sees its first paid revision", async () => {
  await cash();
  forgetCreateAttempt();
  const after = order();
  const draft = { ...after, status: "DRAFT" };
  await onOrderLocalPaid.run({ data: { before: snapshotOfValue(draft), after: snapshotOfValue(after) }, params: { orderId } });
  assert.equal(steps[0].documentAfter.hkCreateAttempted, false);
  assert.equal(order().status, "SYNC_SUCCESS");
}, NEW_ORDER_SYNC);

scenario("an old paid order changed before the trigger ran: a cashier has to check it at 鲸舰", async () => {
  await cash();
  const after = order();
  delete after.hkCreateAttempted;
  forgetCreateAttempt({ updatedAt: new Date().toISOString() });
  const draft = { ...after, status: "DRAFT" };
  await onOrderLocalPaid.run({ data: { before: snapshotOfValue(draft), after: snapshotOfValue(after) }, params: { orderId } });
  assert.deepEqual(hk.calls, []);
  assert.deepEqual(order().sync, NEEDS_MANUAL_CHECK);
  assert.equal("hkCreateAttempted" in order(), false);
}, ["sync-claim", "sync-finish"]);

const OLD_FAILURE = {
  status: "SYNC_FAILED",
  syncStatus: "SYNC_FAILED",
  version: 2,
  sync: { retryCount: 2, lastError: "fetch failed", syncedAt: null },
};

scenario("an old failed order without an HK number: the schedule asks for a manual check once", async () => {
  await cash();
  forgetCreateAttempt(OLD_FAILURE);
  tick(5 * MINUTE);
  await written(runSchedule);
  assert.equal(order().status, "SYNC_FAILED");
  assert.deepEqual(order().sync, NEEDS_MANUAL_CHECK);
  tick(5 * MINUTE);
  await written(runSchedule);
  assert.deepEqual(hk.calls, []);
}, ["sync-requeue"]);

scenario("an old failed order without an HK number: a cashier's retry asks for a manual check once", async () => {
  await cash();
  forgetCreateAttempt({ ...OLD_FAILURE, sync: { ...OLD_FAILURE.sync, retryCount: 7 } });
  tick(MINUTE);
  assert.deepEqual(await retry(), { localOrderId: orderId, status: "SYNC_FAILED", queued: false });
  // More failed tries than the limit stay as they are.
  assert.deepEqual(order().sync, { ...NEEDS_MANUAL_CHECK, retryCount: 7 });
  assert.equal((await retry()).queued, false);
}, ["sync-retry"]);

scenario("an old failed order with an HK number is paid again", async () => {
  await cash();
  hk.orders.set("O-OLD-0001", { paid: false });
  forgetCreateAttempt({ ...OLD_FAILURE, hkOrderNumber: "O-OLD-0001", remoteActualPayment: null });
  tick(5 * MINUTE);
  await written(runSchedule);
  assert.deepEqual(hkActions(), ["order_pay_query", "order_pay", "order_pay_query"]);
  assert.equal(order().status, "SYNC_SUCCESS");
}, ["sync-requeue", ...PAY_AGAIN]);

scenario("an order whose total is not a whole number never reaches 鲸舰", async () => {
  await cash();
  store.set(orderPath(), { ...order(), totalAmount: 222.5 });
  restartRecording();
  const after = order();
  const draft = { ...after, status: "DRAFT" };
  await onOrderLocalPaid.run({ data: { before: snapshotOfValue(draft), after: snapshotOfValue(after) }, params: { orderId } });
  assert.deepEqual(hk.calls, []);
  assert.deepEqual(order().sync, {
    retryCount: 1, lastError: "Tổng tiền đơn POS không hợp lệ; cần đối soát trước khi đồng bộ OpenAPI.", syncedAt: null,
  });
}, ["sync-claim", "sync-finish"]);

scenario("cash for a product sold only in Vietnam: nothing goes to 鲸舰", async () => {
  // A JPULSE Vietnam setting (JPOS 2.0.10): sold at its own price and VAT, never sent to 鲸舰.
  store.set(`pos_vietnam_product_settings/${WAREHOUSE}`, { enabled: true });
  store.set(`pos_vietnam_product_settings/${WAREHOUSE}/products/quà`, {
    version: 3,
    selling_price_vnd: 55000,
    vat_rate: "8%",
    effective_date: "2026-11-01",
    send_sale_to_hk: false,
    import_from_hk: false,
    local_product: { goodsName: "Quà lưu niệm giả", category: 10 },
  });
  await written(() => cash({ items: [{ goodsId: "quà", quantity: 2, quotedPrice: 55000 }], quotedTotalAmount: 110000 }));
  assert.equal(order().totalAmount, 110000);
  assert.equal(order().sendSaleToHk, false);
  assert.equal(order().syncStatus, "SKIPPED");
  assert.equal(order().status, "LOCAL_PAID");
  assert.deepEqual(hk.calls, []);
}, ["checkout"]);

scenario("a second delivery of the trigger writes nothing", async () => {
  const before = structuredClone(store.get(orderPath()));
  await cash();
  const paid = order();
  const event = { data: { before: snapshotOfValue(before), after: snapshotOfValue(paid) }, params: { orderId } };
  await onOrderLocalPaid.run(event);
  await onOrderLocalPaid.run(event);
  assert.equal(hk.calls.length, 3);
}, ["checkout", ...NEW_ORDER_SYNC]);

scenario("after five failed tries only a cashier can queue the order again", async () => {
  hk.script.order_pay = [refused(2001, "Pay failed")];
  await plainCash();
  store.set(orderPath(), { ...order(), sync: { ...order().sync, retryCount: 5 } });
  restartRecording();
  tick(5 * MINUTE);
  await runSchedule();
  assert.equal(order().status, "SYNC_FAILED");
  await written(() => retry());
  assert.equal(order().status, "SYNC_SUCCESS");
}, ["sync-retry", ...PAY_AGAIN]);

scenario("an old order gets its invoice request token when its receipt is opened", async () => {
  await plainCash();
  const legacy = order();
  delete legacy.invoiceRequestToken;
  delete legacy.invoiceRequestCreatedAt;
  store.set(orderPath(), legacy);
  restartRecording();
  tick(MINUTE);
  await getPosOrderForUser(USER, reference());
  // Opening it again finds the token and writes nothing.
  await getPosOrderForUser(USER, reference());
  assert.match(order().invoiceRequestToken, /^[A-Za-z0-9_-]{43}$/);
}, ["invoice-token"]);

// --- Member package sales: one package line, priced by 鲸舰, credited there right after payment ---

const PACKAGE_MEMBER = { uid: "m1", memberCode: "MC-1", fullName: "Khách giả", phone: "0900000000", levelName: "Bạc" };
const MEMBER_PACKAGES = {
  // 100000 including 8% tax.
  "pkg-percent": {
    goodsId: "pkg-percent", name: "Gói 100 điểm giả", paymentAmountVnd: 100000, taxRate: 8, taxRateType: 1, category: 1,
  },
  // 640000 including a fixed tax of 5000.
  "pkg-fixed": {
    goodsId: "pkg-fixed", name: "Gói thuế cố định giả", paymentAmountVnd: 640000, taxRate: 5000, taxRateType: 2, category: 2,
  },
  // 100000 with a fixed tax above the price: the whole price is tax.
  "pkg-all-tax": {
    goodsId: "pkg-all-tax", name: "Gói thuế toàn phần giả", paymentAmountVnd: 100000, taxRate: 150000, taxRateType: 2, category: 1,
  },
};
const packageInput = (goodsId = "pkg-percent") => ({
  localOrderId: orderId,
  shopId: SHOP,
  warehouseId: WAREHOUSE,
  uid: PACKAGE_MEMBER.uid,
  goodsId,
  member: PACKAGE_MEMBER,
});
/** Sell for cash; 鲸舰 prices its order at `remoteAmount` (by default the package price). */
const sellPackageForCash = (goodsId = "pkg-percent", remoteAmount = MEMBER_PACKAGES[goodsId].paymentAmountVnd) => {
  hk.actualPayment = remoteAmount;
  return sellMemberPackageForCashForUser(USER, packageInput(goodsId));
};
const finalizePackage = () => finalizeMemberPackageSaleForUser(USER, reference());
const stillUnpaid = (description) => (body) => ({
  json: {
    success: true,
    code: 0,
    msg: "",
    data: { orderNumber: body.OrderNumber, payStatus: 1, payStatusDesc: description },
  },
});
const PACKAGE_SYNC = ["package-sync-start", "package-remote-order", "package-pay-attempt", "package-sync-finish"];

scenario("a member package paid in cash and credited at 鲸舰", async () => {
  const result = await sellPackageForCash();
  assert.equal(result.status, "SYNC_SUCCESS");
  // A new 鲸舰 order is checked first, then paid, then checked again.
  assert.deepEqual(hk.calls.map((call) => call.action), ["order_create", "order_pay_query", "order_pay", "order_pay_query"]);
  assert.deepEqual(order().items, [{
    goodsId: "pkg-percent",
    goodsName: "Gói 100 điểm giả",
    price: 100000,
    quantity: 1,
    unitPriceBeforeTax: 92593,
    taxRate: 8,
    taxAmount: 7407,
    luckyDrawTicketsPerUnit: 0,
  }]);
  assert.equal(order().remoteActualPayment, 100000);
}, ["package-prepare", "package-cash", ...PACKAGE_SYNC]);

scenario("a package with a fixed tax and lucky-draw tickets, prepared before it is paid", async () => {
  store.set(`pos_lucky_draw_settings/${WAREHOUSE}`, { enabled: true, packageTicketCounts: { "pkg-fixed": 3 } });
  await prepareMemberPackageOrderForUser(USER, packageInput("pkg-fixed"));
  tick(MINUTE);
  // Preparing it again changes nothing.
  await prepareMemberPackageOrderForUser(USER, packageInput("pkg-fixed"));
  tick(MINUTE);
  await sellPackageForCash("pkg-fixed");
  const [line] = order().items;
  assert.deepEqual(
    [line.unitPriceBeforeTax, line.taxRate, line.taxAmount, line.luckyDrawTicketsPerUnit],
    [635000, 0.7874, 5000, 3],
  );
}, ["package-prepare", "package-cash", ...PACKAGE_SYNC]);

scenario("an old package draft gets its lucky-draw count when it is prepared again", async () => {
  await prepareMemberPackageOrderForUser(USER, packageInput());
  const old = order();
  delete old.items[0].luckyDrawTicketsPerUnit;
  store.set(orderPath(), old);
  restartRecording();
  tick(MINUTE);
  await prepareMemberPackageOrderForUser(USER, packageInput());
  assert.equal(order().items[0].luckyDrawTicketsPerUnit, 0);
}, ["package-prepare"]);

scenario("a member package at its Vietnam price, paid in cash", async () => {
  // JPOS 2.0.11: a Vietnam offer prices the package; the draft gets an invoice request token.
  store.set(`pos_vietnam_product_settings/${WAREHOUSE}`, { enabled: true, member_packages_enabled: true });
  store.set(`pos_vietnam_product_settings/${WAREHOUSE}/products/pkg-percent`, {
    version: 2,
    selling_price_vnd: 120000,
    vat_rate: "10%",
    effective_date: "2026-11-01",
    send_sale_to_hk: true,
    import_from_hk: true,
  });
  hk.actualPayment = 120000;
  const result = await sellMemberPackageForCashForUser(USER, { ...packageInput("pkg-percent"), quotedPrice: 120000 });
  assert.equal(result.status, "SYNC_SUCCESS");
  assert.equal(order().totalAmount, 120000);
  assert.equal(order().sendSaleToHk, true);
  assert.match(order().invoiceRequestToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(order().items[0].vatRateName, "10%");
  assert.equal(order().items[0].vietnamSettingsVersion, 2);
  assert.deepEqual(hk.calls[2].body, { OrderNumber: "O-FAKE-0001", PayAmount: 120000 });
}, ["package-prepare", "package-cash", ...PACKAGE_SYNC]);

scenario("a new package order 鲸舰 reports without a payment record is paid", async () => {
  // JPOS 2.0.12 (hkPaymentRecordIsMissing): right after order_create 鲸舰 may answer 2001 with no data.
  hk.script.order_pay_query = [refused(2001, "Thông tin đặt hàng thanh toán không tồn tại")];
  assert.equal((await sellPackageForCash()).status, "SYNC_SUCCESS");
  assert.deepEqual(hk.calls.map((call) => call.action), ["order_create", "order_pay_query", "order_pay", "order_pay_query"]);
}, ["package-prepare", "package-cash", ...PACKAGE_SYNC]);

scenario("鲸舰 refuses the package order", async () => {
  hk.script.order_create = [refused(404, "Order creation failed")];
  await assert.rejects(sellPackageForCash(), MemberRemoteApiError);
  assert.deepEqual(syncedOrder().sync, { retryCount: 1, lastError: "Order creation failed", syncedAt: null });
  assert.equal(order().hkOrderNumber, null);
}, ["package-prepare", "package-cash", "package-sync-start", "package-sync-finish"]);

scenario("鲸舰 prices the package differently: JPOS pays the amount 鲸舰 quotes", async () => {
  // Until JPOS 2.0.11 a different 鲸舰 amount stopped the sync; since 2.0.12 order_pay sends it.
  assert.equal((await sellPackageForCash("pkg-percent", 90000)).status, "SYNC_SUCCESS");
  assert.equal(order().remoteActualPayment, 90000);
  assert.deepEqual(hk.calls.map((call) => call.action), ["order_create", "order_pay_query", "order_pay", "order_pay_query"]);
  assert.deepEqual(hk.calls[2].body, { OrderNumber: "O-FAKE-0001", PayAmount: 90000 });
}, ["package-prepare", "package-cash", ...PACKAGE_SYNC]);

scenario("鲸舰 cannot be reached, the cashier finalizes the package again", async () => {
  hk.script.order_create = [unreachable];
  await assert.rejects(sellPackageForCash(), MemberRemoteApiError);
  assert.equal(order().sync.lastError, "Không thể kết nối OpenAPI: fetch failed");
  tick(MINUTE);
  assert.equal((await finalizePackage()).status, "SYNC_SUCCESS");
  assert.deepEqual(order().sync, { retryCount: 1, lastError: null, syncedAt: order().updatedAt });
}, [
  "package-prepare", "package-cash", "package-sync-start", "package-sync-finish",
  ...PACKAGE_SYNC,
]);

scenario("the package payment fails at 鲸舰, then 鲸舰 reports it paying, then it goes through", async () => {
  hk.script.order_pay = [refused(2001, "Pay failed")];
  await assert.rejects(sellPackageForCash(), MemberRemoteApiError);
  assert.equal(order().sync.lastError, "Pay failed");
  tick(MINUTE);
  // Since JPOS 2.0.12 a retry pays only when 鲸舰 reports the order to be paid (0) or its
  // payment failed (3); while 鲸舰 reports it paying (1), the sync stops before order_pay.
  hk.script.order_pay_query = [stillUnpaid("paying")];
  await assert.rejects(finalizePackage(), MemberRemoteApiError);
  assert.equal(order().sync.lastError, "HK chưa xác nhận đơn có thể thanh toán. Hãy kiểm tra hoặc thử lại đơn hiện tại.");
  tick(MINUTE);
  assert.equal((await finalizePackage()).status, "SYNC_SUCCESS");
  assert.equal(order().sync.retryCount, 2);
}, [
  "package-prepare", "package-cash", ...PACKAGE_SYNC,
  "package-sync-start", "package-sync-finish",
  "package-sync-start", "package-pay-attempt", "package-sync-finish",
]);

scenario("a member package paid by QR, then finalized by the cashier", async () => {
  await prepareMemberPackageOrderForUser(USER, packageInput());
  tick(MINUTE);
  await create({ items: [{ goodsId: "pkg-percent", quantity: 1 }], uid: PACKAGE_MEMBER.uid, member: PACKAGE_MEMBER });
  assert.equal(order().paymentMethodId, "QR_CODE");
  tick(MINUTE);
  await webhook(currentCode());
  assert.equal(order().status, "LOCAL_PAID");
  tick(MINUTE);
  hk.actualPayment = 100000;
  assert.equal((await finalizePackage()).status, "SYNC_SUCCESS");
}, ["package-prepare", "package-qr-stage", "payos-reserve", "payos-link", "payos-paid", ...PACKAGE_SYNC]);

scenario("a package QR cancelled at the POS, then paid in cash", async () => {
  await prepareMemberPackageOrderForUser(USER, packageInput());
  tick(MINUTE);
  await create({ items: [{ goodsId: "pkg-percent", quantity: 1 }], uid: PACKAGE_MEMBER.uid, member: PACKAGE_MEMBER });
  tick(MINUTE);
  await cancelPayOSPaymentForUser(USER, reference(), WAREHOUSE);
  tick(MINUTE);
  assert.equal((await sellPackageForCash()).status, "SYNC_SUCCESS");
  assert.equal(order().paymentMethodId, "CASH");
}, [
  "package-prepare", "package-qr-stage", "payos-reserve", "payos-link", "payos-status",
  "package-cash", ...PACKAGE_SYNC,
]);

scenario("a package whose fixed tax covers the whole price, then its receipt gets an invoice request token", async () => {
  await sellPackageForCash("pkg-all-tax");
  const [line] = order().items;
  // The whole price is tax, and JPOS then writes the tax amount as the rate.
  assert.deepEqual([line.unitPriceBeforeTax, line.taxRate, line.taxAmount], [0, 150000, 100000]);
  assert.equal(order().invoiceRequestToken, undefined);
  tick(MINUTE);
  await getPosOrderForUser(USER, reference());
  assert.match(order().invoiceRequestToken, /^[A-Za-z0-9_-]{43}$/);
}, ["package-prepare", "package-cash", ...PACKAGE_SYNC, "invoice-token"]);
