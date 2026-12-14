const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");

if (process.env.GCLOUD_PROJECT !== "demo-pos-vietnam-sales" ||
    !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? "")) {
  throw new Error("Run with a loopback Firestore emulator and GCLOUD_PROJECT=demo-pos-vietnam-sales.");
}

process.env.HK_API_BASE_URL = "http://127.0.0.1:19999";
process.env.HK_API_APP_ID = "demo-pos-vietnam-sales";
process.env.HK_API_KEY = "demo-key";

const { db, admin } = require("../lib/config/firebase");
const posAuth = require("../lib/services/posAuthService");
const { loadPosProductCatalog } = require("../lib/services/productSyncService");
const {
  checkoutPosOrderForUser,
  onOrderLocalPaid,
  retryFailedOrderSyncs,
  retryPosOrderSyncForUser,
  stagePosOrderForPayOS,
} = require("../lib/order/functions");
const { markPayOSPaymentPaid } = require("../lib/payment/payosFunctions");

test("store pricing and HK policy persist across checkout, PayOS and retries", async (t) => {
  const warehouseId = randomUUID();
  const localGoodsId = randomUUID();
  const hkGoodsId = randomUUID();
  const userId = "demo-cashier";
  const touched = [];
  const ref = (path) => {
    const document = db.doc(path);
    touched.push(document);
    return document;
  };
  t.after(async () => {
    await Promise.all(touched.map((document) => document.delete()));
    await admin.app().delete();
  });
  t.mock.method(posAuth, "getPosAuthSession", async () => ({
    user: { employee_id: "demo", full_name: "Demo" },
    warehouses: [{ id: warehouseId }],
    permissions: { [warehouseId]: { "pos.sales.create": true, "pos.orders.retry_sync": true } },
  }));
  const requests = [];
  let hkPaid = false;
  let allowHkPayment = false;
  let lostCreateReply = false;
  let firstPaymentSent = false;
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(url, "http://127.0.0.1:19999/openapi/action");
    const { action, body } = JSON.parse(request.body);
    requests.push({ action, body: JSON.parse(body) });
    if (action === "order_create") {
      if (lostCreateReply) throw Error("HK received the request, but its response was lost");
      return Response.json({ success: true, data: { orderNumber: "DEMO-HK", actualPayment: 200 } });
    }
    if (action === "order_pay") {
      if (JSON.parse(body).OrderNumber === "HK-FIRST-PAY") firstPaymentSent = true;
      hkPaid = allowHkPayment;
      return Response.json({ success: hkPaid, code: hkPaid ? 0 : 1, msg: "Demo" });
    }
    assert.equal(action, "order_pay_query");
    const { OrderNumber: orderNumber } = JSON.parse(body);
    if (orderNumber === "HK-FIRST-PAY" && !firstPaymentSent) {
      return Response.json({ success: false, code: 2001, msg: "Thông tin đặt hàng thanh toán không tồn tại", data: null });
    }
    if (orderNumber === "HK-PAYING") {
      return Response.json({ success: true, data: { orderNumber, payStatus: 1 } });
    }
    return orderNumber === "UNKNOWN"
      ? Response.json({ success: false, data: null })
      : Response.json({ success: true, data: { orderNumber, payStatus: hkPaid ? 2 : 0 } });
  });

  const store = ref(`pos_vietnam_product_settings/${warehouseId}`);
  const localConfig = ref(`${store.path}/products/${localGoodsId}`);
  const hkConfig = ref(`${store.path}/products/${hkGoodsId}`);
  const ticket = { goodsName: "Vé thử", category: 4, price: 190, afterTaxPrice: 200, ticketsPerUnit: 1 };
  const souvenir = { goodsName: "Quà thử", category: 10, price: 200, afterTaxPrice: 200 };
  const orderSettings = { version: 1, selling_price_vnd: 500, vat_rate: "KCT", effective_date: "2020-01-01" };
  await Promise.all([
    store.set({ enabled: true }),
    ref(`jpos_products/${localGoodsId}`).set({ ...ticket, is_deleted: true, syncStatus: "disabled" }),
    ref(`jpos_products/${hkGoodsId}`).set(souvenir),
    localConfig.set({ ...orderSettings, import_from_hk: false, send_sale_to_hk: false, local_product: ticket }),
    hkConfig.set({ ...orderSettings, import_from_hk: true, send_sale_to_hk: true, vat_rate: "8%" }),
  ]);

  let ordinal = 0;
  const input = (items) => ({
    localOrderId: `ORD-${Date.now()}-${String(++ordinal).padStart(6, "0")}`,
    shopId: 1,
    warehouseId,
    paymentMethodId: "CASH",
    items,
  });
  const orderRef = (data) => ref(`pos_orders/${data.localOrderId}`);
  const line = (goodsId, quotedPrice = 500) => ({ goodsId, quantity: 1, quotedPrice });
  const trigger = async (current, priorStatus = "DRAFT") => {
    const orderId = current.localOrderId;
    ref(`audit_logs/${priorStatus === "DRAFT" ? `pos-order-paid-${orderId}` : `pos-order-retry-${orderId}-${current.sync.retryCount}`}`);
    await onOrderLocalPaid.run({
      params: { orderId },
      data: {
        before: { exists: true, data: () => ({ ...current, status: priorStatus }) },
        after: { exists: true, data: () => current },
      },
    });
  };

  const catalog = await loadPosProductCatalog(warehouseId);
  assert.equal(catalog.products.find((product) => product.goodsId === localGoodsId).afterTaxPrice, 500);
  assert.equal(catalog.products.find((product) => product.goodsId === hkGoodsId).afterTaxPrice, 500);
  await assert.rejects(checkoutPosOrderForUser(userId, input([line(localGoodsId, 200)])), /Giá tại quầy/);
  await assert.rejects(checkoutPosOrderForUser(userId, input([line(localGoodsId), line(hkGoodsId)])), /tách sản phẩm/);

  const cash = input([line(localGoodsId)]);
  const cashRef = orderRef(cash);
  assert.equal((await checkoutPosOrderForUser(userId, cash)).syncStatus, "SKIPPED");
  const cashOrder = (await cashRef.get()).data();
  await trigger(cashOrder);
  assert.equal(cashOrder.hkOrderNumber, null);
  assert.equal(cashOrder.totalAmount, 500);
  assert.equal(cashOrder.items[0].vatRateName, "KCT");
  assert.equal(cashOrder.items[0].ticketCodes.length, 1);
  assert.equal((await retryPosOrderSyncForUser(userId, cash, warehouseId)).queued, false);
  assert.deepEqual(requests, []);

  const qr = input([line(localGoodsId)]);
  const qrRef = orderRef(qr);
  const draft = await stagePosOrderForPayOS(userId, qr);
  const orderCode = 123456;
  const paymentLinkId = "demo-qr";
  await qrRef.update({ paymentDetails: { currentOrderCode: orderCode, attempts: [{
    orderCode, paymentLinkId, status: "PENDING", amount: draft.totalAmount,
  }] } });
  await localConfig.update({ selling_price_vnd: 700, send_sale_to_hk: true, version: 2 });
  await assert.rejects(stagePosOrderForPayOS(userId, qr), /đang có phiên chuyển khoản/);
  await assert.rejects(checkoutPosOrderForUser(userId, qr), /đang có phiên chuyển khoản/);
  assert.equal(await markPayOSPaymentPaid(qrRef, orderCode, {
    orderCode, paymentLinkId, code: "00", amount: 500, currency: "VND",
  }), "PAID");
  const paidQr = (await qrRef.get()).data();
  assert.equal(paidQr.totalAmount, 500);
  assert.equal(paidQr.items[0].vietnamSettingsVersion, 1);
  assert.equal(paidQr.syncStatus, "SKIPPED");
  await trigger(paidQr);
  assert.deepEqual(requests, []);

  const hk = input([line(hkGoodsId)]);
  const hkRef = orderRef(hk);
  await checkoutPosOrderForUser(userId, hk);
  await trigger((await hkRef.get()).data());
  assert.equal((await hkRef.get()).get("status"), "SYNC_FAILED");
  assert.equal((await hkRef.get()).get("remoteActualPayment"), 200);
  await hkConfig.update({ send_sale_to_hk: false, selling_price_vnd: 900, version: 2 });
  allowHkPayment = true;
  assert.equal((await retryPosOrderSyncForUser(userId, hk, warehouseId)).queued, true);
  await trigger((await hkRef.get()).data(), "SYNC_FAILED");
  const hkOrder = (await hkRef.get()).data();
  assert.equal(hkOrder.status, "SYNC_SUCCESS");
  assert.equal(hkOrder.totalAmount, 500);
  assert.equal(hkOrder.items[0].taxAmount, 37);
  assert.equal(requests.filter(({ action }) => action === "order_create").length, 1);
  assert.deepEqual(requests.filter(({ action }) => action === "order_pay").map(({ body }) => body.PayAmount), [200, 200]);

  const staleAt = new Date(Date.now() - 10 * 60_000).toISOString();
  const { hkCreateAttempted, remotePaymentAttemptedAt, ...legacyOrder } = hkOrder;
  assert.equal(hkCreateAttempted, true);
  assert.ok(remotePaymentAttemptedAt);
  async function syncFixture(overrides) {
    const data = input([line(hkGoodsId)]);
    const document = orderRef(data);
    await document.set({
      ...legacyOrder,
      localOrderId: data.localOrderId,
      hkOrderNumber: null,
      sync: { retryCount: 0, lastError: null, syncedAt: null },
      status: "SYNCING",
      syncStatus: "SYNCING",
      syncOperationId: randomUUID(),
      updatedAt: staleAt,
      ...overrides,
    });
    return document;
  }

  const known = await syncFixture({ hkOrderNumber: "HK-ALREADY-PAID" });
  const knownUnpaid = await syncFixture({ hkOrderNumber: "HK-FIRST-PAY", hkCreateAttempted: true });
  const paymentInProgress = await syncFixture({ hkOrderNumber: "HK-PAYING" });
  const unknown = await syncFixture({});
  const unstarted = await syncFixture({ hkCreateAttempted: false });
  const active = await syncFixture({ updatedAt: new Date().toISOString() });
  const refunding = await syncFixture({ paymentStatus: "REFUNDING" });
  const schedule = () => retryFailedOrderSyncs.run({ scheduleTime: new Date().toISOString() });
  await Promise.all([schedule(), schedule()]);
  assert.equal((await active.get()).get("status"), "SYNCING");
  assert.equal((await refunding.get()).get("status"), "SYNCING");
  assert.equal((await known.get()).get("status"), "LOCAL_PAID");
  assert.equal((await unstarted.get()).get("status"), "LOCAL_PAID");
  assert.equal((await unknown.get()).get("sync.requiresHkReconciliation"), true);
  assert.equal((await unknown.get()).get("paymentStatus"), "PAID");

  requests.length = 0;
  await trigger((await known.get()).data(), "SYNCING");
  assert.equal((await known.get()).get("status"), "SYNC_SUCCESS");
  assert.deepEqual(requests.map(({ action }) => action), ["order_pay_query"]);

  requests.length = 0;
  await trigger((await paymentInProgress.get()).data(), "SYNCING");
  assert.equal((await paymentInProgress.get()).get("status"), "SYNC_FAILED");
  assert.deepEqual(requests.map(({ action }) => action), ["order_pay_query"]);

  requests.length = 0;
  await trigger((await knownUnpaid.get()).data(), "SYNCING");
  assert.equal((await knownUnpaid.get()).get("status"), "SYNC_SUCCESS");
  assert.deepEqual(requests.map(({ action }) => action), ["order_pay_query", "order_pay", "order_pay_query"]);

  requests.length = 0;
  lostCreateReply = true;
  const queued = (await unstarted.get()).data();
  await Promise.all([trigger(queued, "SYNCING"), trigger(queued, "SYNCING")]);
  lostCreateReply = false;
  await schedule();
  assert.equal((await unstarted.get()).get("sync.requiresHkReconciliation"), true);
  assert.equal((await retryPosOrderSyncForUser(userId, { localOrderId: unstarted.id }, warehouseId)).queued, false);
  assert.deepEqual(requests.map(({ action }) => action), ["order_create"]);
  assert.equal((await unstarted.get()).get("status"), "SYNC_FAILED");

  const reconcile = (hkOrderNumber) => retryPosOrderSyncForUser(userId, { localOrderId: unknown.id, hkOrderNumber }, warehouseId);
  await assert.rejects(reconcile("UNKNOWN"), { code: "failed-precondition" });
  await assert.rejects(reconcile("DEMO-HK"), { code: "already-exists" });
  assert.equal((await reconcile("HK-RECOVERED")).queued, true);
  requests.length = 0;
  await trigger((await unknown.get()).data(), "SYNC_FAILED");
  assert.equal((await unknown.get()).get("status"), "SYNC_SUCCESS");
  assert.equal((await unknown.get()).get("hkOrderNumber"), "HK-RECOVERED");
  assert.deepEqual(requests.map(({ action }) => action), ["order_pay_query"]);

  await store.update({ enabled: false });
  const paused = input([line(hkGoodsId, 200)]);
  orderRef(paused);
  assert.equal((await checkoutPosOrderForUser(userId, paused)).totalAmount, 200);
});
