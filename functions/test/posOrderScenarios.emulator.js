/* eslint-disable @typescript-eslint/no-require-imports */
// JJL bước C, đợt 2: sinh bộ tình huống bán tiền mặt qua backend để backend JJL phát lại
// (jjl-data-sync, api/tests/fixtures/pos_order_scenarios.json). 8 thao tác của getPosAuthSession: prepareOrder,
// checkoutOrder, getOrder, getOrderStatus, getOrders, retryOrderSync, resolveVoucher, listVoucherCodeFormats.
//
// Chạy chính code JPOS đã build (lib/) trên Firestore emulator, không bao giờ trên project thật. Mỗi tình huống:
// Firestore trước (một nền cộng phần sửa), giờ đóng băng, đầu vào. Ghi lại: kết quả hay lỗi như khung callable trả,
// các tài liệu bị ghi, và mã vé, mã yêu cầu hóa đơn đã sinh (thay nguồn ngẫu nhiên bằng giá trị băm từ tên tình
// huống, theo thứ tự dùng). Chạy với TZ=UTC như Cloud Functions, không có SHADOW_BACKEND_URL:
//
//   npm run build && TZ=UTC FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 GCLOUD_PROJECT=demo-jjl-pos-order \
//     POS_ORDER_SCENARIOS_OUT=<file> node --test test/posOrderScenarios.emulator.js
//
// Không có tình huống liên kết mã HK thật (retryOrderSync kèm hkOrderNumber khi đơn cần đối chiếu): JPOS hỏi 鲸舰 ở bước
// này, backend JJL không gọi 鲸舰, nên app luôn gửi trường hợp đó về Cloud Functions (orderService.ts).
//
// Dữ liệu đều là dữ liệu giả (email đuôi example.invalid).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execSync } = require("node:child_process");

const PROJECT = "demo-jjl-pos-order";
if (process.env.GCLOUD_PROJECT !== PROJECT || process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:8085") {
  throw new Error(`Chỉ chạy trên emulator 127.0.0.1:8085 với GCLOUD_PROJECT=${PROJECT}.`);
}
if (process.env.TZ !== "UTC") {
  throw new Error("Chạy với TZ=UTC: Cloud Functions chạy giờ UTC.");
}
if (process.env.SHADOW_BACKEND_URL) {
  throw new Error("Bỏ SHADOW_BACKEND_URL: bộ sinh không gửi lệnh ghi song song.");
}

const RealDate = Date;
const { Timestamp } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
// Hàm encode của khung callable (đổi undefined thành null). firebase-functions không xuất nó trong "exports", nên nạp
// theo đường dẫn file.
const { encode } = require(path.resolve(__dirname, "../node_modules/firebase-functions/lib/common/providers/https.js"));
const { db } = require("../lib/config/firebase");
const { getPosAuthSession } = require("../lib/auth/functions");
const invoiceToken = require("../lib/order/invoiceRequestToken");
const productTax = require("../lib/services/productTax");
const productGrouping = require("../lib/services/productGrouping");
const productVisibility = require("../lib/services/productVisibilityPolicy");
const vietnamPricing = require("../lib/services/vietnamSalePricing");
const voucherCalculation = require("../lib/services/voucherCalculation");
const voucherResolution = require("../lib/services/voucherResolutionService");
const reportAccess = require("../lib/order/reportAccessPolicy");
const orderLifecycle = require("../lib/order/orderLifecycle");
const orderHistoryRange = require("../lib/order/orderHistoryRange");
const invoiceSnapshot = require("../lib/order/invoicePaymentSnapshot");
const luckyDrawPolicy = require("../lib/luckyDraw/luckyDrawSettingsPolicy");
const orderFunctions = require("../lib/order/functions");

const EMULATOR_DOCUMENTS =
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

// 10:00 ngày 03/12/2026 giờ Việt Nam.
const NOW = RealDate.UTC(2026, 11, 3, 3, 0, 0, 0);
const iso = (ms) => new RealDate(ms).toISOString();
const WAREHOUSE = "wh-store-1";
const OTHER_WAREHOUSE = "wh-store-2";
const MAIN_WAREHOUSE = "wh-main";
const SHOP = 101;
const OTHER_SHOP = 102;
const DEVICE = "device-1";
const CREDENTIAL = "credential-of-device-1";
// Đơn đã có (lập lúc 09:55 giờ Việt Nam) và mã đơn mới.
const ORDER = "ORD-1796266500000-AB12CD";
const NEW_ORDER = "ORD-1796266800000-ZX98YU";
const ORDER_CREATED_AT = iso(NOW - 5 * MINUTE_MS);
const TOKEN = `${"Aa0_".repeat(10)}Bb-`;

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const clone = (value) => JSON.parse(JSON.stringify(value));

/** Bỏ các khóa trong `keys` khỏi bản sao của `value` (trường thiếu hẳn, khác với null). */
function without(value, ...keys) {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

// ---------- Nguồn ngẫu nhiên cố định ----------
// Mã vé: `JT-` + crypto.randomUUID (biến toàn cục) trong order/functions.ts. Mã yêu cầu hóa đơn:
// createInvoiceRequestToken (randomBytes). Thay cả hai bằng giá trị băm từ tên tình huống và số thứ tự; ghi lại theo
// thứ tự đã dùng để backend phát lại.
const random = { seed: "", uuids: [], tokens: [] };
invoiceToken.createInvoiceRequestToken = () => {
  const value = createHash("sha256").update(`token:${random.seed}:${random.tokens.length + 1}`).digest("base64url");
  random.tokens.push(value);
  return value;
};
globalThis.crypto.randomUUID = () => {
  const hex = sha256(`uuid:${random.seed}:${random.uuids.length + 1}`);
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const value = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  random.uuids.push(value);
  return value;
};

// ---------- Giá trị Firestore trong bộ tình huống ----------
// JSON thường cho chuỗi, số, true/false, null, mảng, map. Thẻ: {"$timestamp": ISO} là Timestamp; {"$double": "NaN" |
// "Infinity" | "-Infinity" | "-0"} là số thực JSON không ghi được. Như thư viện Node, số nguyên an toàn là integerValue,
// số khác là doubleValue.
function toFirestore(value) {
  if (Array.isArray(value)) return value.map(toFirestore);
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 1 && typeof value.$timestamp === "string") {
      return Timestamp.fromMillis(RealDate.parse(value.$timestamp));
    }
    if (keys.length === 1 && typeof value.$double === "string") return Number(value.$double);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toFirestore(item)]));
  }
  return value;
}

function timestampIso(timestamp) {
  const base = new RealDate(timestamp.seconds * 1000).toISOString().slice(0, 19);
  const nanos = timestamp.nanoseconds;
  return nanos % 1_000_000 === 0
    ? `${base}.${String(nanos / 1_000_000).padStart(3, "0")}Z`
    : `${base}.${String(Math.floor(nanos / 1000)).padStart(6, "0")}Z`;
}

// Kết quả của hàm thuần có thể chứa undefined: trường mang undefined được bỏ như JSON; undefined đứng riêng (giá trị trả
// về, phần tử mảng) ghi là {"$undefined": true}.
function toFixture(value) {
  if (value === undefined) return { $undefined: true };
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return { $double: "NaN" };
    if (!Number.isFinite(value)) return { $double: value > 0 ? "Infinity" : "-Infinity" };
    if (Object.is(value, -0)) return { $double: "-0" };
    return value;
  }
  if (value instanceof Timestamp) return { $timestamp: timestampIso(value) };
  if (Array.isArray(value)) return value.map(toFixture);
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => [key, toFixture(item)]),
    );
  }
  throw new Error(`Kiểu chưa hỗ trợ trong bộ tình huống: ${typeof value}`);
}

/** JSON có khóa map sắp xếp, để so hai tài liệu. */
function canonical(value) {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))
      : item);
}

async function seed(documents) {
  const response = await fetch(EMULATOR_DOCUMENTS, { method: "DELETE" });
  assert.equal(response.ok, true, "xóa dữ liệu emulator");
  const batch = db.batch();
  for (const [documentPath, data] of Object.entries(documents)) batch.set(db.doc(documentPath), toFirestore(data));
  await batch.commit();
}

/** Mọi tài liệu trên emulator, kể cả collection con, theo đường dẫn. */
async function dump() {
  const documents = {};
  const walk = async (collections) => {
    await Promise.all(collections.map(async (collection) => {
      const references = await collection.listDocuments();
      const snapshots = references.length > 0 ? await db.getAll(...references) : [];
      for (const snapshot of snapshots) {
        if (snapshot.exists) documents[snapshot.ref.path] = toFixture(snapshot.data());
      }
      await Promise.all(references.map(async (reference) => walk(await reference.listCollections())));
    }));
  };
  await walk(await db.listCollections());
  return Object.fromEntries(Object.entries(documents).sort(([left], [right]) => (left < right ? -1 : 1)));
}

/** Tài liệu bị ghi: đường dẫn và tài liệu sau khi ghi; null là bị xóa. */
function changes(before, after) {
  const written = {};
  for (const [documentPath, data] of Object.entries(after)) {
    if (!(documentPath in before) || canonical(before[documentPath]) !== canonical(data)) written[documentPath] = data;
  }
  for (const documentPath of Object.keys(before)) {
    if (!(documentPath in after)) written[documentPath] = null;
  }
  return written;
}

/** Kết quả như khung callable trả cho app: lỗi HttpsError giữ mã, câu báo và details; lỗi khác thành "INTERNAL". */
function errorOutcome(error) {
  if (error instanceof HttpsError) {
    return {
      error: {
        status: error.httpErrorCode.canonicalName,
        message: error.message,
        http_status: error.httpErrorCode.status,
        ...(error.details === undefined ? {} : { details: clone(error.details) }),
      },
    };
  }
  return { error: { status: "INTERNAL", message: "INTERNAL", http_status: 500 } };
}

/** Kết quả hay lỗi của một hàm thuần; lỗi không phải HttpsError ghi tên lớp lỗi. */
function pure(work) {
  try {
    return { result: toFixture(work()) };
  } catch (error) {
    if (error instanceof HttpsError) return errorOutcome(error);
    return { error: { status: "INTERNAL", type: error?.constructor?.name ?? typeof error } };
  }
}

async function invoke(data, uid) {
  const request = { data, auth: uid ? { uid, token: { uid } } : undefined, rawRequest: {}, acceptsStreaming: false };
  try {
    return { result: encode(await getPosAuthSession.run(request)) };
  } catch (error) {
    return errorOutcome(error);
  }
}

// ---------- Dữ liệu mẫu ----------

function user(overrides = {}) {
  return {
    username: "Cashier.One",
    email: "cashier.one@example.invalid",
    full_name: "Thu Ngan Mot",
    employee_id: "E001",
    status: "ACTIVE",
    is_deleted: false,
    workplace_facility_id: WAREHOUSE,
    mfa_enabled: false,
    ...overrides,
  };
}

function assignment(overrides = {}) {
  return {
    user_id: "user-1",
    warehouse_id: WAREHOUSE,
    role_id: "cashier",
    assigned_by: "admin-1",
    valid_from: "2026-11-01",
    valid_until: null,
    is_active: true,
    is_deleted: false,
    scope_origin: "DIRECT",
    ...overrides,
  };
}

function device(overrides = {}) {
  return {
    name: "Quay 1",
    status: "ACTIVE",
    is_deleted: false,
    warehouse_id: WAREHOUSE,
    credential_hash: sha256(CREDENTIAL),
    payment_latency_optimization_enabled: true,
    ...overrides,
  };
}

const deviceAuth = (overrides = {}) => ({ device_id: DEVICE, device_credential: CREDENTIAL, ...overrides });

const PRODUCTS = {
  "p-food": {
    goodsName: "Nuoc suoi", price: 15000, afterTaxPrice: 0, taxRate: 10, taxRateType: 1, category: 3,
    typeName: "Do uong", isEnabled: true, isOpenSales: true, is_deleted: false,
  },
  "p-ticket": {
    goodsName: "Ve vao cong", price: 100000, afterTaxPrice: 108000, taxRate: 8, taxRateType: 1, category: 4,
    ticketsPerUnit: 2, typeId: "T-VE",
  },
  "p-toy": { goodsName: "Gau bong", price: 50000, afterTaxPrice: 54000, taxRate: 8, taxRateType: 1, category: 2 },
  "p-play": { goodsName: "Luot choi", price: 30000, taxRate: 0, category: 6 },
  "p-card": { goodsName: "Goi thanh vien", price: 500000, afterTaxPrice: 500000, category: 1 },
  "p-value": { goodsName: "Nap the", price: 200000, category: 10 },
  "p-hidden": { goodsName: "Hang an", price: 10000, category: 3 },
  "p-snack": { goodsName: "Banh", price: 12000, category: 3, typeName: " SNACK " },
  "p-off": { goodsName: "Ngung ban", price: 10000, category: 3, isOpenSales: false },
  "p-disabled": { goodsName: "Tat dong bo", price: 10000, category: 3, syncStatus: "disabled" },
  "p-deleted": { goodsName: "Da xoa", price: 10000, category: 3, is_deleted: true },
  "p-noname": { goodsName: "", price: 10000, category: 3 },
  "p-string-price": {
    goodsName: "Gia chuoi", price: "25000", afterTaxPrice: " 27000 ", taxRate: "8", taxRateType: "1", category: "2",
  },
  "p-nan": { goodsName: "Gia NaN", price: { $double: "NaN" }, category: 3 },
  "p-negative": { goodsName: "Gia am", price: -5, category: 3 },
  "p-fraction": {
    goodsName: "Gia le", price: 10000.5, afterTaxPrice: 10999.5, taxRate: 10, taxRateType: 1, category: 3,
  },
  "p-tax-fixed": { goodsName: "Thue khoan", price: 20000, afterTaxPrice: 21000, taxRate: 1000, taxRateType: 2, category: 3 },
  "p-tax-fixed-only": {
    goodsName: "Thue khoan 2", price: 21000, afterTaxPrice: 21000, taxRate: 1500, taxRateType: 2, category: 3,
  },
  "p-tax-third": { goodsName: "Thue le", price: 10000, afterTaxPrice: 10000, taxRate: 3, taxRateType: 1, category: 3 },
  "p-ticket-bad": { goodsName: "Ve loi", price: 50000, category: 4, ticketsPerUnit: 1.5 },
  "p-many-tickets": { goodsName: "Combo ve", price: 1000, category: 4, ticketsPerUnit: 600 },
};

function lucky(overrides = {}) {
  return {
    warehouseId: WAREHOUSE,
    enabled: true,
    paperSize: "POS80",
    programName: "Boc tham",
    ticketTitle: "Phieu",
    message: "Chuc mung",
    footerMessage: "Cam on",
    packageTicketCounts: { "p-toy": 2, "p-play": 1, "p-card": 5 },
    version: 1,
    ...overrides,
  };
}

function campaign(overrides = {}) {
  return {
    name: "Tang nuoc",
    status: "ACTIVE",
    is_deleted: false,
    valid_from: "2026-12-01",
    valid_to: "2026-12-31",
    reward_value: 0,
    prefix: "FREE",
    suffix: "X",
    code_counts: { available: 5, distributed: 3, used: 1 },
    revision: 4,
    ...overrides,
  };
}

function setting(campaignId, overrides = {}) {
  return {
    warehouse_id: WAREHOUSE,
    campaign_id: campaignId,
    enabled: true,
    is_deleted: false,
    product_id: "p-food",
    quantity: 1,
    ...overrides,
  };
}

function code(campaignId, overrides = {}) {
  return {
    campaign_id: campaignId,
    reward_type: "FREE_ITEM",
    status: "AVAILABLE",
    is_deleted: false,
    revision: 1,
    ...overrides,
  };
}

const settingPath = (warehouseId, campaignId) => `pos_voucher_campaign_settings/${warehouseId}__${campaignId}`;

function order(overrides = {}) {
  return {
    localOrderId: ORDER,
    hkOrderNumber: null,
    hkCreateAttempted: false,
    invoiceRequestToken: TOKEN,
    invoiceRequestCreatedAt: ORDER_CREATED_AT,
    shopId: SHOP,
    warehouseId: WAREHOUSE,
    deviceId: DEVICE,
    createdBy: "user-1",
    operatorId: "E001",
    operatorFirebaseUid: "user-1",
    operatorName: "Thu Ngan Mot",
    status: "DRAFT",
    sendSaleToHk: true,
    paymentMethod: "CASH",
    paymentMethodId: "CASH",
    paymentMethodName: "Tiền mặt",
    subtotalAmount: 15000,
    discountAmount: 0,
    totalAmount: 15000,
    items: [{
      goodsId: "p-food", goodsName: "Nuoc suoi", price: 15000, quantity: 1, unitPriceBeforeTax: 13636, taxRate: 10,
      taxAmount: 1364, ticketsPerUnit: 0, luckyDrawTicketsPerUnit: 0,
    }],
    sync: { retryCount: 0, lastError: null, syncedAt: null },
    createdAt: ORDER_CREATED_AT,
    updatedAt: ORDER_CREATED_AT,
    ...overrides,
  };
}

const paid = (overrides = {}) => order({
  status: "LOCAL_PAID", paymentStatus: "PAID", syncStatus: "PENDING", paidAt: ORDER_CREATED_AT, ...overrides,
});

function baseState() {
  return {
    "users/user-1": user(),
    "users/user-2": user({
      username: "lead.one", email: "lead.one@example.invalid", full_name: "Truong Ca", employee_id: "E002",
    }),
    "users/user-3": user({
      username: "viewer.one", email: "viewer.one@example.invalid", full_name: "Nguoi Xem", employee_id: "E003",
    }),
    "users/user-4": user({
      username: "other.store", email: "other.store@example.invalid", full_name: "Cua Hang Khac", employee_id: "E004",
    }),
    "roles/cashier": {
      is_deleted: false,
      permissions: { "pos.login": true, "pos.sales.create": true, "pos.orders.read_own_today": true },
    },
    "roles/lead": {
      is_deleted: false,
      permissions: { "pos.login": true, "pos.sales.create": true, "pos.orders.read": true, "pos.orders.retry_sync": true },
    },
    "roles/viewer": { is_deleted: false, permissions: { "pos.login": true } },
    "user_warehouse_roles/assign-1": assignment(),
    "user_warehouse_roles/assign-2": assignment({ user_id: "user-2", role_id: "lead" }),
    "user_warehouse_roles/assign-3": assignment({ user_id: "user-3", role_id: "viewer" }),
    "user_warehouse_roles/assign-4": assignment({ user_id: "user-4", role_id: "lead", warehouse_id: OTHER_WAREHOUSE }),
    [`warehouses/${WAREHOUSE}`]: {
      name: "Landmark Store", code: "LM81", type: "STORE", status: "ACTIVE", is_deleted: false, address: "Q1",
    },
    [`warehouses/${OTHER_WAREHOUSE}`]: { name: "Beta Store", code: "BT01", type: "STORE", status: "ACTIVE", is_deleted: false },
    [`warehouses/${MAIN_WAREHOUSE}`]: { name: "Kho Tong", code: "K0001", type: "MAIN", status: "ACTIVE", is_deleted: false },
    [`pos_devices/${DEVICE}`]: device(),
    ...Object.fromEntries(Object.entries(PRODUCTS).map(([id, data]) => [`jpos_products/${id}`, data])),
    [`pos_product_visibility_settings/${WAREHOUSE}`]: {
      disabled_product_ids: ["p-hidden"], disabled_group_keys: ["category:3:name:snack"],
    },
    [`pos_lucky_draw_settings/${WAREHOUSE}`]: lucky(),
    [`pos_vietnam_product_settings/${WAREHOUSE}`]: { enabled: false, member_packages_enabled: false },
    "marketing_voucher_campaigns/camp-free": campaign(),
    "marketing_voucher_campaigns/camp-pct": campaign({
      name: "Giam 10 phan tram", valid_from: "2026-11-15", valid_to: "2026-12-03", reward_value: 10, prefix: "PCT",
      suffix: "", code_counts: { available: 10, distributed: 2, used: 0 }, revision: 2,
    }),
    "marketing_voucher_campaigns/camp-ticket": campaign({
      name: "Tang ve", valid_from: "2026-12-03", valid_to: "2027-01-31", prefix: "TIX", suffix: "VN",
      code_counts: { available: 1 }, revision: 1,
    }),
    [settingPath(WAREHOUSE, "camp-free")]: setting("camp-free"),
    [settingPath(WAREHOUSE, "camp-pct")]: setting("camp-pct", { product_id: "p-ticket" }),
    [settingPath(WAREHOUSE, "camp-ticket")]: setting("camp-ticket", { product_id: "p-ticket", quantity: 2 }),
    [settingPath(OTHER_WAREHOUSE, "camp-free")]: setting("camp-free", { warehouse_id: OTHER_WAREHOUSE }),
    "marketing_voucher_codes/FREE0001X": code("camp-free", { campaign_name: "Tang nuoc" }),
    "marketing_voucher_codes/FREE0002X": code("camp-free", { status: "DISTRIBUTED", revision: 3 }),
    "marketing_voucher_codes/PCT0001": code("camp-pct", {
      reward_type: "DISCOUNT_PERCENT", reward_value: 10, status: "DISTRIBUTED", revision: 2,
    }),
    "marketing_voucher_codes/PCT0002": code("camp-pct", { reward_type: "DISCOUNT_PERCENT", reward_value: 15 }),
    "marketing_voucher_codes/TIX0001VN": code("camp-ticket", { reward_type: "FREE_TICKET" }),
    "marketing_voucher_codes/USED0001": code("camp-free", { status: "USED" }),
  };
}

const VIETNAM_PRODUCTS = `pos_vietnam_product_settings/${WAREHOUSE}/products`;

function vietnamState() {
  return {
    ...baseState(),
    [`pos_vietnam_product_settings/${WAREHOUSE}`]: { enabled: true, member_packages_enabled: true },
    [`${VIETNAM_PRODUCTS}/p-ticket`]: {
      version: 3, selling_price_vnd: 120000, vat_rate: "8%", effective_date: "2026-12-01", send_sale_to_hk: true,
      import_from_hk: true,
    },
    [`${VIETNAM_PRODUCTS}/p-value`]: {
      version: 1, selling_price_vnd: 200000, vat_rate: "KCT", effective_date: "2026-12-03", send_sale_to_hk: false,
      import_from_hk: false, local_product: { goodsName: "Nap the VN", category: 10, price: 0 },
    },
    [`${VIETNAM_PRODUCTS}/p-card`]: {
      version: 2, selling_price_vnd: 450000, vat_rate: "0%", effective_date: "2026-11-01", send_sale_to_hk: true,
      import_from_hk: true,
    },
  };
}

const BASES = { base: baseState(), vietnam: vietnamState() };

// ---------- Tình huống gọi hàm ----------

const line = (goodsId, quantity, quotedPrice) => ({ goodsId, quantity, ...(quotedPrice === undefined ? {} : { quotedPrice }) });
const cart = (overrides = {}) => ({
  localOrderId: NEW_ORDER, shopId: SHOP, warehouseId: WAREHOUSE, items: [line("p-food", 1, 15000)], voucherCodes: [],
  ...overrides,
});
const cash = (overrides = {}) => cart({ paymentMethodId: "CASH", quotedTotalAmount: 15000, ...overrides });
const member = (overrides = {}) => ({
  uid: "member-1", memberCode: "M001", fullName: " Nguyen Van A ", phone: "0901234567", levelName: "Gold", ...overrides,
});
const ordersAt = (path) => `pos_orders/${path}`;

function callCases() {
  const cases = [];
  const add = (name, action, payload, options = {}) => cases.push({
    name,
    base: options.base ?? "base",
    set: options.set ?? {},
    now: iso(options.now ?? NOW),
    uid: options.uid === undefined ? "user-1" : options.uid,
    data: options.data ?? { device_auth: deviceAuth(), action, ...(payload === undefined ? {} : { payload }) },
  });
  const existing = (data) => ({ [ordersAt(ORDER)]: data });

  // prepareOrder
  add("prepare_new_food", "prepareOrder", cart());
  add("prepare_new_ticket_two", "prepareOrder", cart({ items: [line("p-ticket", 2, 108000)] }));
  add("prepare_new_lucky", "prepareOrder", cart({ items: [line("p-toy", 3, 54000), line("p-play", 2, 30000)] }));
  add("prepare_new_member", "prepareOrder", cart({ uid: " member-1 ", member: member({ uid: "member-1 " }) }));
  add("prepare_new_member_code_blank", "prepareOrder", cart({ uid: "member-1", member: member({ memberCode: "  " }) }));
  add("prepare_new_member_code_null", "prepareOrder", cart({ uid: "member-1", member: member({ memberCode: null }) }));
  add("prepare_new_vouchers_kept", "prepareOrder", cart({ voucherCodes: [" free0001x ", "PCT0001"] }));
  add("prepare_new_no_quote", "prepareOrder", cart({ items: [line("p-food", 1)] }));
  add("prepare_new_device_id_overridden", "prepareOrder", cart({ deviceId: "fake-device" }));
  add("prepare_existing_same_user", "prepareOrder", cart({ localOrderId: ORDER }), { set: existing(order()) });
  add("prepare_existing_add_member", "prepareOrder", cart({ localOrderId: ORDER, uid: "member-1", member: member() }), {
    set: existing(order()),
  });
  add("prepare_existing_uid_already_set", "prepareOrder", cart({ localOrderId: ORDER, uid: "member-1" }), {
    set: existing(order({ uid: "member-1" })),
  });
  add("prepare_existing_uid_missing", "prepareOrder", cart({ localOrderId: ORDER, uid: "member-1" }), {
    set: existing(order()),
  });
  add("prepare_existing_other_user", "prepareOrder", cart({ localOrderId: ORDER }), {
    set: existing(order({ createdBy: "user-2" })),
  });
  add("prepare_existing_other_shop", "prepareOrder", cart({ localOrderId: ORDER }), {
    set: existing(order({ shopId: OTHER_SHOP })),
  });
  add("prepare_existing_other_member", "prepareOrder", cart({ localOrderId: ORDER, uid: "member-1" }), {
    set: existing(order({ uid: "member-9" })),
  });
  add("prepare_existing_other_member_snapshot", "prepareOrder",
    cart({ localOrderId: ORDER, uid: "member-1", member: member() }),
    { set: existing(order({ member: member({ uid: "member-2" }) })) });
  add("prepare_existing_paid", "prepareOrder", cart({ localOrderId: ORDER }), { set: existing(paid()) });
  add("prepare_quote_changed", "prepareOrder", cart({ items: [line("p-food", 1, 14000)] }));
  add("prepare_missing_product", "prepareOrder", cart({ items: [line("p-ghost", 1, 1000)] }));
  add("prepare_hidden_product", "prepareOrder", cart({ items: [line("p-hidden", 1, 10000)] }));
  add("prepare_hidden_group", "prepareOrder", cart({ items: [line("p-snack", 1, 12000)] }));
  add("prepare_not_open", "prepareOrder", cart({ items: [line("p-off", 1, 10000)] }));
  add("prepare_sync_disabled", "prepareOrder", cart({ items: [line("p-disabled", 1, 10000)] }));
  add("prepare_deleted_product", "prepareOrder", cart({ items: [line("p-deleted", 1, 10000)] }));
  add("prepare_no_name", "prepareOrder", cart({ items: [line("p-noname", 1, 10000)] }));
  add("prepare_string_price", "prepareOrder", cart({ items: [line("p-string-price", 2, 27000)] }));
  add("prepare_nan_price", "prepareOrder", cart({ items: [line("p-nan", 1, 0)] }));
  add("prepare_negative_price", "prepareOrder", cart({ items: [line("p-negative", 1, 0)] }));
  add("prepare_fraction_price", "prepareOrder", cart({ items: [line("p-fraction", 3, 10999.5)] }));
  add("prepare_tax_fixed", "prepareOrder",
    cart({ items: [line("p-tax-fixed", 1, 21000), line("p-tax-fixed-only", 2, 21000), line("p-tax-third", 1, 10000)] }));
  add("prepare_ticket_fraction", "prepareOrder", cart({ items: [line("p-ticket-bad", 2, 50000)] }));
  add("prepare_too_many_tickets_item", "prepareOrder", cart({ items: [line("p-many-tickets", 2, 1000)] }));
  add("prepare_too_many_tickets_total", "prepareOrder",
    cart({ items: [line("p-many-tickets", 1, 1000), line("p-ticket", 250, 108000)] }));
  add("prepare_too_many_lucky", "prepareOrder", cart({ items: [line("p-toy", 101, 54000)] }));
  add("prepare_lucky_disabled", "prepareOrder", cart({ items: [line("p-toy", 1, 54000)] }), {
    set: { [`pos_lucky_draw_settings/${WAREHOUSE}`]: lucky({ enabled: false }) },
  });
  add("prepare_lucky_missing", "prepareOrder", cart({ items: [line("p-toy", 1, 54000)] }), {
    set: { [`pos_lucky_draw_settings/${WAREHOUSE}`]: null },
  });
  add("prepare_lucky_counts_missing", "prepareOrder", cart({ items: [line("p-toy", 1, 54000)] }), {
    set: { [`pos_lucky_draw_settings/${WAREHOUSE}`]: without(lucky(), "packageTicketCounts") },
  });
  add("prepare_lucky_count_string", "prepareOrder", cart({ items: [line("p-toy", 2, 54000)] }), {
    set: { [`pos_lucky_draw_settings/${WAREHOUSE}`]: lucky({ enabled: "yes", packageTicketCounts: { "p-toy": "3" } }) },
  });
  add("prepare_lucky_category_string", "prepareOrder", cart({ items: [line("p-string-price", 1, 27000)] }), {
    set: { [`pos_lucky_draw_settings/${WAREHOUSE}`]: lucky({ packageTicketCounts: { "p-string-price": 4 } }) },
  });
  add("prepare_visibility_missing", "prepareOrder", cart({ items: [line("p-hidden", 1, 10000)] }), {
    set: { [`pos_product_visibility_settings/${WAREHOUSE}`]: null },
  });
  add("prepare_visibility_odd_values", "prepareOrder", cart({ items: [line("p-food", 1, 15000)] }), {
    set: { [`pos_product_visibility_settings/${WAREHOUSE}`]: { disabled_product_ids: "p-food", disabled_group_keys: [5, null] } },
  });
  add("prepare_vn_ticket_price", "prepareOrder", cart({ items: [line("p-ticket", 1, 120000)] }), { base: "vietnam" });
  add("prepare_vn_ticket_old_quote", "prepareOrder", cart({ items: [line("p-ticket", 1, 108000)] }), { base: "vietnam" });
  add("prepare_vn_ticket_no_quote", "prepareOrder", cart({ items: [line("p-ticket", 1)] }), { base: "vietnam" });
  add("prepare_vn_internal_value", "prepareOrder", cart({ items: [line("p-value", 1, 200000)] }), { base: "vietnam" });
  add("prepare_vn_mixed", "prepareOrder", cart({ items: [line("p-value", 1, 200000), line("p-ticket", 1, 120000)] }), {
    base: "vietnam",
  });
  add("prepare_vn_member_package", "prepareOrder", cart({ items: [line("p-card", 1, 500000)] }), { base: "vietnam" });
  add("prepare_vn_member_package_disabled", "prepareOrder", cart({ items: [line("p-card", 1, 500000)] }), {
    base: "vietnam",
    set: { [`pos_vietnam_product_settings/${WAREHOUSE}`]: { enabled: true, member_packages_enabled: false } },
  });
  add("prepare_vn_future_internal", "prepareOrder", cart({ items: [line("p-value", 1, 200000)] }), {
    base: "vietnam",
    set: {
      [`${VIETNAM_PRODUCTS}/p-value`]: {
        version: 1, selling_price_vnd: 200000, vat_rate: "KCT", effective_date: "2026-12-04", send_sale_to_hk: false,
        import_from_hk: false, local_product: { goodsName: "Nap the VN", category: 10 },
      },
    },
  });
  add("prepare_vn_future_hk", "prepareOrder", cart({ items: [line("p-ticket", 1, 108000)] }), {
    base: "vietnam",
    set: {
      [`${VIETNAM_PRODUCTS}/p-ticket`]: {
        version: 4, selling_price_vnd: 130000, vat_rate: "10%", effective_date: "2026-12-04", send_sale_to_hk: true,
        import_from_hk: true,
      },
    },
  });
  add("prepare_vn_store_disabled", "prepareOrder", cart({ items: [line("p-ticket", 1, 108000)] }), {
    base: "vietnam", set: { [`pos_vietnam_product_settings/${WAREHOUSE}`]: { enabled: "true" } },
  });
  add("prepare_vn_bad_vat", "prepareOrder", cart({ items: [line("p-ticket", 1, 108000)] }), {
    base: "vietnam",
    set: {
      [`${VIETNAM_PRODUCTS}/p-ticket`]: {
        version: 5, selling_price_vnd: 120000.5, vat_rate: "7%", effective_date: "2026-12-01", send_sale_to_hk: true,
      },
    },
  });

  // Kiểm đầu vào.
  add("prepare_bad_order_id", "prepareOrder", cart({ localOrderId: "ORD-123-ABC" }));
  add("prepare_order_id_lowercase", "prepareOrder", cart({ localOrderId: "ORD-1796266800000-zx98yu" }));
  add("prepare_shop_zero", "prepareOrder", cart({ shopId: 0 }));
  add("prepare_shop_string", "prepareOrder", cart({ shopId: "101" }));
  add("prepare_shop_fraction", "prepareOrder", cart({ shopId: 1.5 }));
  add("prepare_warehouse_missing", "prepareOrder", without(cart(), "warehouseId"));
  add("prepare_warehouse_other", "prepareOrder", cart({ warehouseId: OTHER_WAREHOUSE }));
  add("prepare_warehouse_padded", "prepareOrder", cart({ warehouseId: ` ${WAREHOUSE} ` }));
  add("prepare_warehouse_number", "prepareOrder", cart({ warehouseId: 5 }));
  add("prepare_uid_blank", "prepareOrder", cart({ uid: "   " }));
  add("prepare_uid_long", "prepareOrder", cart({ uid: "u".repeat(129) }));
  add("prepare_uid_number", "prepareOrder", cart({ uid: 7 }));
  add("prepare_member_without_uid", "prepareOrder", cart({ member: member() }));
  add("prepare_member_null", "prepareOrder", cart({ uid: "member-1", member: null }));
  add("prepare_member_code_number", "prepareOrder", cart({ uid: "member-1", member: member({ memberCode: 5 }) }));
  add("prepare_member_name_long", "prepareOrder", cart({ uid: "member-1", member: member({ fullName: "n".repeat(121) }) }));
  add("prepare_voucher_short", "prepareOrder", cart({ voucherCodes: ["ABC"] }));
  add("prepare_voucher_not_string", "prepareOrder", cart({ voucherCodes: [1234] }));
  add("prepare_voucher_duplicate", "prepareOrder", cart({ voucherCodes: ["free0001x", "FREE0001X"] }));
  add("prepare_voucher_not_array", "prepareOrder", cart({ voucherCodes: "FREE0001X" }));
  add("prepare_items_empty", "prepareOrder", cart({ items: [] }));
  add("prepare_items_not_array", "prepareOrder", cart({ items: { goodsId: "p-food", quantity: 1 } }));
  add("prepare_quantity_zero", "prepareOrder", cart({ items: [line("p-food", 0, 15000)] }));
  add("prepare_quantity_1000", "prepareOrder", cart({ items: [line("p-food", 1000, 15000)] }));
  add("prepare_quantity_999", "prepareOrder", cart({ items: [line("p-food", 999, 15000)] }));
  add("prepare_quantity_fraction", "prepareOrder", cart({ items: [line("p-food", 1.5, 15000)] }));
  add("prepare_quantity_string", "prepareOrder", cart({ items: [line("p-food", "1", 15000)] }));
  add("prepare_item_null", "prepareOrder", cart({ items: [null] }));
  add("prepare_goods_slash", "prepareOrder", cart({ items: [line("p/food", 1, 15000)] }));
  add("prepare_goods_dot", "prepareOrder", cart({ items: [line("..", 1, 15000)] }));
  add("prepare_goods_blank", "prepareOrder", cart({ items: [line("  ", 1, 15000)] }));
  add("prepare_goods_duplicate", "prepareOrder", cart({ items: [line("p-food", 1, 15000), line("p-food", 2, 15000)] }));
  add("prepare_quoted_price_string", "prepareOrder", cart({ items: [line("p-food", 1, "15000")] }));
  add("prepare_quoted_price_negative", "prepareOrder", cart({ items: [line("p-food", 1, -1)] }));
  add("prepare_quoted_total_negative", "prepareOrder", cart({ quotedTotalAmount: -1 }));
  add("prepare_quoted_total_string", "prepareOrder", cart({ quotedTotalAmount: "15000" }));
  add("prepare_payload_string", "prepareOrder", "abc");
  add("prepare_payload_array", "prepareOrder", [cart()]);
  add("prepare_payload_missing", "prepareOrder", undefined);
  add("prepare_viewer_no_sales", "prepareOrder", cart(), { uid: "user-3" });
  add("prepare_user_missing", "prepareOrder", cart(), { uid: "ghost" });
  add("prepare_other_store_user", "prepareOrder", cart(), { uid: "user-4" });
  add("prepare_unauthenticated", "prepareOrder", cart(), { uid: null });
  add("prepare_bad_device", "prepareOrder", cart(), {
    data: { device_auth: deviceAuth({ device_credential: "sai" }), action: "prepareOrder", payload: cart() },
  });

  // checkoutOrder
  add("checkout_new_cash", "checkoutOrder", cash());
  add("checkout_new_ticket", "checkoutOrder", cash({ items: [line("p-ticket", 2, 108000)], quotedTotalAmount: 216000 }));
  add("checkout_new_lucky_and_ticket", "checkoutOrder", cash({
    items: [line("p-toy", 2, 54000), line("p-ticket", 1, 108000)], quotedTotalAmount: 216000,
  }));
  add("checkout_new_member", "checkoutOrder", cash({ uid: "member-1", member: member() }));
  add("checkout_new_no_quote_total", "checkoutOrder", without(cash(), "quotedTotalAmount"));
  add("checkout_new_fraction", "checkoutOrder", cash({ items: [line("p-fraction", 3, 10999.5)], quotedTotalAmount: 32998.5 }));
  add("checkout_vn_internal", "checkoutOrder", cash({ items: [line("p-value", 1, 200000)], quotedTotalAmount: 200000 }), {
    base: "vietnam",
  });
  add("checkout_vn_ticket", "checkoutOrder", cash({ items: [line("p-ticket", 1, 120000)], quotedTotalAmount: 120000 }), {
    base: "vietnam",
  });
  add("checkout_existing_draft", "checkoutOrder", cash({ localOrderId: ORDER }), { set: existing(order()) });
  // Đơn nháp do bản trước 2.0.15 lập: không có hkCreateAttempted, và thanh toán không thêm vào.
  add("checkout_existing_old_draft", "checkoutOrder", cash({ localOrderId: ORDER }), {
    set: existing(without(order(), "hkCreateAttempted")),
  });
  add("checkout_existing_draft_new_items", "checkoutOrder", cash({
    localOrderId: ORDER, items: [line("p-ticket", 1, 108000)], quotedTotalAmount: 108000, uid: "member-1",
    member: member(),
  }), { set: existing(order({ voucherCodes: ["OLD0001"] })) });
  add("checkout_existing_bad_token", "checkoutOrder", cash({ localOrderId: ORDER }), {
    set: existing(without(order({ invoiceRequestToken: "short" }), "invoiceRequestCreatedAt")),
  });
  add("checkout_existing_paid", "checkoutOrder", cash({ localOrderId: ORDER }), { set: existing(paid()) });
  add("checkout_existing_synced", "checkoutOrder", cash({ localOrderId: ORDER }), {
    set: existing(paid({ status: "SYNC_SUCCESS", syncStatus: "SUCCESS", hkOrderNumber: "HK-0001" })),
  });
  add("checkout_existing_paid_missing_fields", "checkoutOrder", cash({ localOrderId: ORDER }), {
    set: existing(without(paid(), "hkOrderNumber", "syncStatus", "paidAt")),
  });
  add("checkout_existing_cancelled", "checkoutOrder", cash({ localOrderId: ORDER }), {
    set: existing(order({ status: "CANCELLED" })),
  });
  add("checkout_existing_sync_cancelled", "checkoutOrder", cash({ localOrderId: ORDER }), {
    set: existing(paid({ syncStatus: "CANCELLED" })),
  });
  add("checkout_existing_package", "checkoutOrder", cash({ localOrderId: ORDER }), {
    set: existing(order({ orderKind: "MEMBER_PACKAGE" })),
  });
  add("checkout_existing_payos_pending", "checkoutOrder", cash({ localOrderId: ORDER }), {
    set: existing(order({ paymentDetails: { provider: "payos", currentOrderCode: 1, attempts: [{ status: "PENDING" }] } })),
  });
  add("checkout_existing_payos_link_open", "checkoutOrder", cash({ localOrderId: ORDER }), {
    set: existing(order({
      paymentDetails: {
        provider: "payos", currentOrderCode: 1,
        attempts: [{ status: "CANCELLED", paymentLinkId: "pl-1", remoteCancellationConfirmed: false }],
      },
    })),
  });
  add("checkout_existing_payos_expired", "checkoutOrder", cash({ localOrderId: ORDER }), {
    set: existing(order({
      paymentDetails: { provider: "payos", currentOrderCode: 1, attempts: [{ status: "EXPIRED", paymentLinkId: "pl-1" }] },
    })),
  });
  add("checkout_existing_fixed_transfer", "checkoutOrder", cash({ localOrderId: ORDER }), {
    set: existing(order({ fixedTransferDetails: { status: "AWAITING_MANUAL_CONFIRMATION" } })),
  });
  add("checkout_existing_other_user", "checkoutOrder", cash({ localOrderId: ORDER }), {
    set: existing(order({ createdBy: "user-2" })),
  });
  add("checkout_existing_other_store", "checkoutOrder", cash({ localOrderId: ORDER }), {
    set: existing(order({ warehouseId: OTHER_WAREHOUSE })),
  });
  add("checkout_existing_no_local_order_id", "checkoutOrder", cash({ localOrderId: ORDER }), {
    set: existing(without(order(), "localOrderId")),
  });
  add("checkout_existing_snapshot_exists", "checkoutOrder", cash({ localOrderId: ORDER }), {
    set: { ...existing(order()), [ordersAt(`${ORDER}/invoice_snapshots/payment`)]: { schemaVersion: 1 } },
  });
  add("checkout_qr", "checkoutOrder", cash({ paymentMethodId: "QR_CODE" }));
  add("checkout_method_unknown", "checkoutOrder", cash({ paymentMethodId: "VISA" }));
  add("checkout_method_padded", "checkoutOrder", cash({ paymentMethodId: " CASH " }));
  add("checkout_method_missing", "checkoutOrder", without(cash(), "paymentMethodId"));
  add("checkout_method_long", "checkoutOrder", cash({ paymentMethodId: "C".repeat(129) }));
  // JPOS_PAYMENT_METHODS[id] là tra thuộc tính đối tượng: "constructor" ra một hàm, không bị từ chối ở bước kiểm.
  add("checkout_method_constructor", "checkoutOrder", cash({ paymentMethodId: "constructor" }));
  add("checkout_method_constructor_existing", "checkoutOrder", cash({ localOrderId: ORDER, paymentMethodId: "toString" }), {
    set: existing(order()),
  });
  add("checkout_quote_total_changed", "checkoutOrder", cash({ quotedTotalAmount: 14000 }));
  add("checkout_viewer_no_sales", "checkoutOrder", cash(), { uid: "user-3" });
  add("checkout_bad_order_id", "checkoutOrder", cash({ localOrderId: "x" }));

  // checkoutOrder có voucher.
  add("checkout_voucher_free_item", "checkoutOrder", cash({
    items: [line("p-food", 2, 15000)], voucherCodes: ["FREE0001X"], quotedTotalAmount: 15000,
  }));
  add("checkout_voucher_distributed", "checkoutOrder", cash({
    items: [line("p-food", 2, 15000)], voucherCodes: ["FREE0002X"], quotedTotalAmount: 15000,
  }));
  add("checkout_voucher_percent", "checkoutOrder", cash({
    items: [line("p-ticket", 1, 108000)], voucherCodes: ["PCT0001"], quotedTotalAmount: 97200,
  }));
  add("checkout_voucher_free_and_percent", "checkoutOrder", cash({
    items: [line("p-food", 2, 15000), line("p-ticket", 1, 108000)], voucherCodes: ["PCT0001", "FREE0001X"],
    quotedTotalAmount: 110700,
  }));
  add("checkout_voucher_percent_rounding", "checkoutOrder", cash({
    items: [line("p-ticket", 1, 108000), line("p-fraction", 1, 10999.5)], voucherCodes: ["PCT0002"],
    quotedTotalAmount: 101149.5,
  }));
  add("checkout_voucher_percent_quote_changed", "checkoutOrder", cash({
    items: [line("p-ticket", 1, 108000), line("p-fraction", 1, 10999.5)], voucherCodes: ["PCT0002"],
    quotedTotalAmount: 100449.5,
  }));
  add("checkout_voucher_two_percent", "checkoutOrder", cash({
    items: [line("p-ticket", 1, 108000)], voucherCodes: ["PCT0001", "PCT0002"], quotedTotalAmount: 0,
  }));
  add("checkout_voucher_not_found", "checkoutOrder", cash({ voucherCodes: ["NOPE1234"] }));
  add("checkout_voucher_used", "checkoutOrder", cash({ voucherCodes: ["USED0001"] }));
  add("checkout_voucher_lowercase", "checkoutOrder", cash({
    items: [line("p-food", 2, 15000)], voucherCodes: [" free0001x "], quotedTotalAmount: 15000,
  }));
  add("checkout_voucher_semicolon", "checkoutOrder", cash({
    items: [line("p-food", 2, 15000)], voucherCodes: ["FREE0001X;EXTRA"], quotedTotalAmount: 15000,
  }));
  add("checkout_voucher_semicolon_short", "checkoutOrder", cash({ voucherCodes: ["AB;CDEFG"] }));
  add("checkout_voucher_fullwidth", "checkoutOrder", cash({
    items: [line("p-food", 2, 15000)], voucherCodes: ["ＦＲＥＥ０００１Ｘ"], quotedTotalAmount: 15000,
  }));
  add("checkout_voucher_missing_product", "checkoutOrder", cash({ voucherCodes: ["PCT0001"] }));
  add("checkout_voucher_quantity_short", "checkoutOrder", cash({
    items: [line("p-ticket", 1, 108000)], voucherCodes: ["TIX0001VN"], quotedTotalAmount: 0,
  }));
  add("checkout_voucher_free_over_quantity", "checkoutOrder", cash({ voucherCodes: ["FREE0001X", "FREE0002X"], quotedTotalAmount: 0 }));
  add("checkout_voucher_full_discount", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }));
  // Hai mã cùng chiến dịch: một transaction cập nhật bộ đếm của chiến dịch hai lần.
  add("checkout_voucher_same_campaign_twice", "checkoutOrder", cash({
    items: [line("p-food", 3, 15000)], voucherCodes: ["FREE0001X", "FREE0002X"], quotedTotalAmount: 15000,
  }));
  add("checkout_voucher_ticket_free", "checkoutOrder", cash({
    items: [line("p-ticket", 3, 108000)], voucherCodes: ["TIX0001VN"], quotedTotalAmount: 108000,
  }));
  add("checkout_voucher_other_order_reserved", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: {
      "pos_voucher_redemptions/FREE0001X": {
        order_id: "ORD-1796266000000-OTHER1", status: "RESERVED", expires_at: { $timestamp: iso(NOW + 5 * MINUTE_MS) },
      },
    },
  });
  add("checkout_voucher_other_order_expired", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: {
      "pos_voucher_redemptions/FREE0001X": {
        order_id: "ORD-1796266000000-OTHER1", status: "RESERVED", expires_at: { $timestamp: iso(NOW - MINUTE_MS) },
      },
    },
  });
  add("checkout_voucher_other_order_expiry_string", "checkoutOrder",
    cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
      set: {
        "pos_voucher_redemptions/FREE0001X": {
          order_id: "ORD-1796266000000-OTHER1", status: " RESERVED ", expires_at: iso(NOW + 5 * MINUTE_MS),
        },
      },
    });
  add("checkout_voucher_other_order_completed", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { "pos_voucher_redemptions/FREE0001X": { order_id: "ORD-1796266000000-OTHER1", status: "COMPLETED" } },
  });
  add("checkout_voucher_other_order_cancelled", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { "pos_voucher_redemptions/FREE0001X": { order_id: "ORD-1796266000000-OTHER1", status: "CANCELLED" } },
  });
  const reservedSnapshot = {
    code: "PCT0001", campaignId: "camp-pct", campaignName: "Giam cu", rewardType: "DISCOUNT_PERCENT", rewardValue: 20,
    product: { goodsId: "p-ticket", goodsName: "Ve", price: 108000, quantity: 1 }, discountAmount: 21600,
  };
  const reservedOrder = {
    ...existing(order({
      paymentMethod: "QR_CODE", paymentMethodId: "QR_CODE", paymentMethodName: "Chuyển khoản",
      voucherCodes: ["PCT0001"], vouchers: [reservedSnapshot],
      paymentDetails: {
        provider: "payos", currentOrderCode: 1,
        attempts: [{ status: "CANCELLED", paymentLinkId: "pl-1", remoteCancellationConfirmed: true }],
      },
    })),
    "pos_voucher_redemptions/PCT0001": {
      order_id: ORDER, status: "RESERVED", expires_at: { $timestamp: iso(NOW + 10 * MINUTE_MS) },
    },
  };
  add("checkout_voucher_reserved_same_order", "checkoutOrder", cash({
    localOrderId: ORDER, items: [line("p-ticket", 1, 108000)], voucherCodes: ["PCT0001"], quotedTotalAmount: 86400,
  }), { set: reservedOrder });
  // Mã đã giữ chỗ cho chính đơn này: không đọc chiến dịch, nhưng vẫn cập nhật bộ đếm, nên chiến dịch đã xóa thì lỗi.
  add("checkout_voucher_reserved_campaign_deleted", "checkoutOrder", cash({
    localOrderId: ORDER, items: [line("p-ticket", 1, 108000)], voucherCodes: ["PCT0001"], quotedTotalAmount: 86400,
  }), { set: { ...reservedOrder, "marketing_voucher_campaigns/camp-pct": null } });
  add("checkout_voucher_reserved_expired_same_order", "checkoutOrder", cash({
    localOrderId: ORDER, items: [line("p-ticket", 1, 108000)], voucherCodes: ["PCT0001"], quotedTotalAmount: 86400,
  }), {
    set: {
      ...reservedOrder,
      "pos_voucher_redemptions/PCT0001": {
        order_id: ORDER, status: "RESERVED", expires_at: { $timestamp: iso(NOW - 10 * MINUTE_MS) },
      },
    },
  });
  add("checkout_voucher_reserved_snapshot_other_campaign", "checkoutOrder", cash({
    localOrderId: ORDER, items: [line("p-ticket", 1, 108000)], voucherCodes: ["PCT0001"], quotedTotalAmount: 97200,
  }), {
    set: {
      ...existing(order({ vouchers: [{ ...reservedSnapshot, campaignId: "camp-old" }] })),
      "pos_voucher_redemptions/PCT0001": {
        order_id: ORDER, status: "RESERVED", expires_at: { $timestamp: iso(NOW + 10 * MINUTE_MS) },
      },
    },
  });
  add("checkout_voucher_campaign_inactive", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { "marketing_voucher_campaigns/camp-free": campaign({ status: "PAUSED" }) },
  });
  add("checkout_voucher_campaign_expired", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { "marketing_voucher_campaigns/camp-free": campaign({ valid_to: "2026-12-02" }) },
  });
  add("checkout_voucher_campaign_future", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { "marketing_voucher_campaigns/camp-free": campaign({ valid_from: "2026-12-04" }) },
  });
  add("checkout_voucher_campaign_missing", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { "marketing_voucher_campaigns/camp-free": null },
  });
  add("checkout_voucher_setting_missing", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { [settingPath(WAREHOUSE, "camp-free")]: null },
  });
  add("checkout_voucher_setting_disabled", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { [settingPath(WAREHOUSE, "camp-free")]: setting("camp-free", { enabled: false }) },
  });
  add("checkout_voucher_setting_no_product", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { [settingPath(WAREHOUSE, "camp-free")]: setting("camp-free", { product_id: "  " }) },
  });
  add("checkout_voucher_product_hidden", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { [settingPath(WAREHOUSE, "camp-free")]: setting("camp-free", { product_id: "p-hidden" }) },
  });
  add("checkout_voucher_product_missing", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { [settingPath(WAREHOUSE, "camp-free")]: setting("camp-free", { product_id: "p-ghost" }) },
  });
  add("checkout_voucher_unsupported_type", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { "marketing_voucher_codes/FREE0001X": code("camp-free", { reward_type: "CASHBACK" }) },
  });
  add("checkout_voucher_no_campaign_link", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { "marketing_voucher_codes/FREE0001X": code(" ") },
  });
  add("checkout_voucher_code_deleted", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { "marketing_voucher_codes/FREE0001X": code("camp-free", { is_deleted: true }) },
  });
  add("checkout_voucher_percent_invalid", "checkoutOrder", cash({
    items: [line("p-ticket", 1, 108000)], voucherCodes: ["PCT0002"], quotedTotalAmount: 0,
  }), {
    set: {
      "marketing_voucher_codes/PCT0002": code("camp-pct", { reward_type: "DISCOUNT_PERCENT", reward_value: 0 }),
      "marketing_voucher_campaigns/camp-pct": campaign({ name: "Giam", reward_value: 150, prefix: "PCT", suffix: "" }),
    },
  });
  add("checkout_voucher_percent_from_campaign", "checkoutOrder", cash({
    items: [line("p-ticket", 1, 108000)], voucherCodes: ["PCT0002"], quotedTotalAmount: 81000,
  }), {
    set: {
      "marketing_voucher_codes/PCT0002": code("camp-pct", { reward_type: "DISCOUNT_PERCENT", reward_value: "abc" }),
      "marketing_voucher_campaigns/camp-pct": campaign({ name: "", reward_value: "25", prefix: "PCT", suffix: "" }),
    },
  });
  add("checkout_voucher_bad_quantity", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { [settingPath(WAREHOUSE, "camp-free")]: setting("camp-free", { quantity: 0 }) },
  });
  add("checkout_voucher_vn_priced", "checkoutOrder", cash({
    items: [line("p-ticket", 2, 120000)], voucherCodes: ["TIX0001VN"], quotedTotalAmount: 0,
  }), { base: "vietnam" });
  add("checkout_voucher_audit_exists", "checkoutOrder", cash({ voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }), {
    set: { "audit_logs/pos-voucher-FREE0001X": { id: "pos-voucher-FREE0001X" } },
  });
  add("checkout_voucher_counts_missing", "checkoutOrder", cash({ voucherCodes: ["FREE0002X"], quotedTotalAmount: 0 }), {
    set: { "marketing_voucher_campaigns/camp-free": without(campaign(), "code_counts", "revision") },
  });
  add("checkout_voucher_existing_draft", "checkoutOrder", cash({
    localOrderId: ORDER, items: [line("p-food", 2, 15000)], voucherCodes: ["FREE0001X"], quotedTotalAmount: 15000,
  }), { set: existing(order()) });

  // getOrder
  const own = (overrides = {}) => existing(paid(overrides));
  add("get_order_own_today", "getOrder", { localOrderId: ORDER }, { set: own() });
  add("get_order_without_token", "getOrder", { localOrderId: ORDER }, { set: existing(without(paid(), "invoiceRequestToken")) });
  add("get_order_bad_token", "getOrder", { localOrderId: ORDER }, { set: own({ invoiceRequestToken: "x" }) });
  add("get_order_lead_other_user", "getOrder", { localOrderId: ORDER }, { uid: "user-2", set: own() });
  add("get_order_cashier_other_user", "getOrder", { localOrderId: ORDER }, { set: own({ createdBy: "user-2" }) });
  add("get_order_own_yesterday", "getOrder", { localOrderId: ORDER }, {
    set: own({ createdAt: iso(NOW - 17 * HOUR_MS) }),
  });
  add("get_order_own_vn_midnight", "getOrder", { localOrderId: ORDER }, { set: own({ createdAt: "2026-12-02T17:00:00.000Z" }) });
  add("get_order_own_before_vn_midnight", "getOrder", { localOrderId: ORDER }, {
    set: own({ createdAt: "2026-12-02T16:59:59.999Z" }),
  });
  add("get_order_own_at_day_end", "getOrder", { localOrderId: ORDER }, {
    now: RealDate.UTC(2026, 11, 3, 16, 59, 59, 999), set: own(),
  });
  add("get_order_own_next_day", "getOrder", { localOrderId: ORDER }, { now: RealDate.UTC(2026, 11, 3, 17, 0, 0, 0), set: own() });
  add("get_order_viewer_own", "getOrder", { localOrderId: ORDER }, { uid: "user-3", set: own({ createdBy: "user-3" }) });
  add("get_order_other_warehouse", "getOrder", { localOrderId: ORDER }, { uid: "user-2", set: own({ warehouseId: OTHER_WAREHOUSE }) });
  add("get_order_not_found", "getOrder", { localOrderId: ORDER });
  add("get_order_bad_id", "getOrder", { localOrderId: "ORD-1" });
  add("get_order_payload_missing", "getOrder", undefined);
  add("get_order_timestamps", "getOrder", { localOrderId: ORDER }, {
    set: own({
      refundedAt: { $timestamp: "2026-12-03T02:58:00.000Z" },
      paymentDetails: { provider: "payos", lastCheckedAt: { $timestamp: "2026-12-03T02:57:30.500Z" }, attempts: [] },
    }),
  });
  add("get_order_created_at_timestamp", "getOrder", { localOrderId: ORDER }, {
    set: own({ createdAt: { $timestamp: ORDER_CREATED_AT } }),
  });
  add("get_order_lead_created_at_timestamp", "getOrder", { localOrderId: ORDER }, {
    uid: "user-2", set: existing(without(paid({ createdAt: { $timestamp: ORDER_CREATED_AT } }), "invoiceRequestToken")),
  });

  // getOrderStatus
  add("status_own", "getOrderStatus", { localOrderId: ORDER }, {
    set: own({ syncStatus: "FAILED", status: "SYNC_FAILED", sync: { retryCount: 3, lastError: "HK timeout", syncedAt: null } }),
  });
  add("status_other_user", "getOrderStatus", { localOrderId: ORDER }, { uid: "user-2", set: own() });
  add("status_not_found", "getOrderStatus", { localOrderId: ORDER });
  add("status_missing_fields", "getOrderStatus", { localOrderId: ORDER }, {
    set: existing(without(order(), "hkOrderNumber", "sync", "updatedAt")),
  });
  add("status_bad_id", "getOrderStatus", { localOrderId: 5 });

  // getOrders: đơn trong ngày, hôm qua, kho khác, của người khác, createdAt không phải chuỗi.
  const history = {
    [ordersAt("ORD-1796266500000-AAA001")]: paid({ localOrderId: "ORD-1796266500000-AAA001", createdAt: "2026-12-03T01:00:00.000Z" }),
    [ordersAt("ORD-1796266500000-AAA002")]: order({
      localOrderId: "ORD-1796266500000-AAA002", createdBy: "user-2", createdAt: "2026-12-03T02:00:00.000Z",
    }),
    [ordersAt("ORD-1796266500000-AAA003")]: paid({ localOrderId: "ORD-1796266500000-AAA003", createdAt: "2026-12-02T10:00:00.000Z" }),
    [ordersAt("ORD-1796266500000-AAA004")]: paid({
      localOrderId: "ORD-1796266500000-AAA004", warehouseId: OTHER_WAREHOUSE, createdAt: "2026-12-03T01:30:00.000Z",
    }),
    [ordersAt("ORD-1796266500000-AAA005")]: paid({
      localOrderId: "ORD-1796266500000-AAA005", createdAt: { $timestamp: "2026-12-03T01:45:00.000Z" },
    }),
    [ordersAt("ORD-1796266500000-AAA006")]: without(paid({ localOrderId: "ORD-1796266500000-AAA006" }), "createdAt"),
    [ordersAt("ORD-1796266500000-AAA007")]: paid({ localOrderId: "ORD-1796266500000-AAA007", createdAt: "2026-12-02T17:00:00.000Z" }),
    [ordersAt("ORD-1796266500000-AAA008")]: paid({ localOrderId: "ORD-1796266500000-AAA008", createdAt: "2026-12-03T16:59:59.999Z" }),
  };
  add("orders_today_default_lead", "getOrders", {}, { uid: "user-2", set: history });
  add("orders_today_default_cashier", "getOrders", {}, { set: history });
  add("orders_explicit_range_lead", "getOrders", {
    startAt: "2026-12-02T00:00:00.000Z", endAt: "2026-12-03T02:00:00.000Z",
  }, { uid: "user-2", set: history });
  add("orders_cashier_within_today", "getOrders", {
    startAt: "2026-12-02T17:00:00.000Z", endAt: "2026-12-03T17:00:00.000Z",
  }, { set: history });
  add("orders_cashier_yesterday", "getOrders", {
    startAt: "2026-12-01T17:00:00.000Z", endAt: "2026-12-02T17:00:00.000Z",
  }, { set: history });
  add("orders_cashier_non_iso", "getOrders", {
    startAt: "2026-12-03T00:00:00+07:00", endAt: "2026-12-03T10:00:00Z",
  }, { set: history });
  add("orders_viewer", "getOrders", {}, { uid: "user-3", set: history });
  add("orders_range_too_long", "getOrders", {
    startAt: "2026-12-02T00:00:00.000Z", endAt: "2026-12-03T02:00:00.001Z",
  }, { uid: "user-2", set: history });
  add("orders_range_26_hours", "getOrders", {
    startAt: "2026-12-02T00:00:00.000Z", endAt: "2026-12-03T02:00:00.000Z",
  }, { uid: "user-2", set: history });
  add("orders_range_reversed", "getOrders", {
    startAt: "2026-12-03T02:00:00.000Z", endAt: "2026-12-02T02:00:00.000Z",
  }, { uid: "user-2" });
  add("orders_range_garbage", "getOrders", { startAt: "garbage", endAt: "2026-12-03T02:00:00.000Z" }, { uid: "user-2" });
  add("orders_range_only_start", "getOrders", { startAt: "2026-12-03T00:00:00.000Z" }, { uid: "user-2" });
  add("orders_payload_other_warehouse", "getOrders", { warehouseId: OTHER_WAREHOUSE }, { uid: "user-2" });
  add("orders_payload_missing", "getOrders", undefined, { uid: "user-2", set: history });
  add("orders_lead_at_day_start", "getOrders", {}, { uid: "user-2", now: RealDate.UTC(2026, 11, 2, 17, 0, 0, 0), set: history });
  add("orders_other_store_user", "getOrders", {}, { uid: "user-4", set: history });

  // retryOrderSync. Từ 2.0.15: đơn chưa có mã HK mà không chắc chưa gửi order_create (hkCreateAttempted khác false) thì
  // chờ thu ngân đối chiếu với HK, không xếp lại.
  const failed = (overrides = {}) => existing(paid({
    status: "SYNC_FAILED", syncStatus: "FAILED", version: 3, hkCreateAttempted: false,
    sync: { retryCount: 5, lastError: "HK timeout", syncedAt: null }, ...overrides,
  }));
  const failedWithout = (keys, overrides = {}) => existing(without(failed(overrides)[ordersAt(ORDER)], ...keys));
  const needsCheck = {
    retryCount: 5, lastError: "Cần đối chiếu với HK và nhập mã đơn HK đã xác minh trước khi đồng bộ lại.", syncedAt: null,
    requiresHkReconciliation: true,
  };
  const bothStores = {
    "user_warehouse_roles/assign-5": assignment({ user_id: "user-2", role_id: "lead", warehouse_id: OTHER_WAREHOUSE }),
  };
  add("retry_queued", "retryOrderSync", { localOrderId: ORDER }, { uid: "user-2", set: failed() });
  add("retry_queued_with_hk_number", "retryOrderSync", { localOrderId: ORDER }, {
    uid: "user-2", set: failed({ hkOrderNumber: "HK-0001", hkCreateAttempted: true, remoteActualPayment: 15000 }),
  });
  add("retry_queued_old_order_with_hk_number", "retryOrderSync", { localOrderId: ORDER }, {
    uid: "user-2", set: failedWithout(["hkCreateAttempted"], { hkOrderNumber: "HK-0001" }),
  });
  add("retry_queued_without_sync", "retryOrderSync", { localOrderId: ORDER }, { uid: "user-2", set: failedWithout(["sync"]) });
  add("retry_no_version_no_payment_status", "retryOrderSync", { localOrderId: ORDER }, {
    uid: "user-2", set: failedWithout(["version", "paymentStatus"]),
  });
  add("retry_unknown_create", "retryOrderSync", { localOrderId: ORDER }, {
    uid: "user-2", set: failedWithout(["hkCreateAttempted"]),
  });
  add("retry_create_attempted", "retryOrderSync", { localOrderId: ORDER }, {
    uid: "user-2", set: failed({ hkCreateAttempted: true, sync: { retryCount: 9, lastError: "fetch failed", syncedAt: null } }),
  });
  add("retry_create_attempted_null", "retryOrderSync", { localOrderId: ORDER }, {
    uid: "user-2", set: failed({ hkCreateAttempted: null, hkOrderNumber: "" }),
  });
  add("retry_unknown_create_without_sync", "retryOrderSync", { localOrderId: ORDER }, {
    uid: "user-2", set: failedWithout(["hkCreateAttempted", "sync", "version"]),
  });
  add("retry_already_waiting_for_hk_number", "retryOrderSync", { localOrderId: ORDER }, {
    uid: "user-2", set: failed({ hkCreateAttempted: true, sync: needsCheck }),
  });
  add("retry_device_other_store", "retryOrderSync", { localOrderId: ORDER }, {
    uid: "user-2", set: { ...bothStores, ...failed({ warehouseId: OTHER_WAREHOUSE }) },
  });
  add("retry_link_number_blank", "retryOrderSync", { localOrderId: ORDER, hkOrderNumber: "  " }, { uid: "user-2", set: failed() });
  add("retry_link_number_spaces_inside", "retryOrderSync", { localOrderId: ORDER, hkOrderNumber: "HK 01" }, {
    uid: "user-2", set: failed(),
  });
  add("retry_link_number_long", "retryOrderSync", { localOrderId: ORDER, hkOrderNumber: "H".repeat(65) }, {
    uid: "user-2", set: failed(),
  });
  add("retry_link_number_null", "retryOrderSync", { localOrderId: ORDER, hkOrderNumber: null }, { uid: "user-2", set: failed() });
  add("retry_link_number_not_string", "retryOrderSync", { localOrderId: ORDER, hkOrderNumber: 12345 }, {
    uid: "user-2", set: failed(),
  });
  add("retry_link_not_needed", "retryOrderSync", { localOrderId: ORDER, hkOrderNumber: "HK-0001" }, {
    uid: "user-2", set: failed(),
  });
  add("retry_link_already_has_number", "retryOrderSync", { localOrderId: ORDER, hkOrderNumber: " HK-0001 " }, {
    uid: "user-2", set: failed({ hkOrderNumber: "HK-0002", hkCreateAttempted: true, sync: needsCheck }),
  });
  add("retry_link_not_failed", "retryOrderSync", { localOrderId: ORDER, hkOrderNumber: "HK-0001" }, {
    uid: "user-2", set: own({ sync: needsCheck }),
  });
  add("retry_not_failed", "retryOrderSync", { localOrderId: ORDER }, { uid: "user-2", set: own() });
  add("retry_cancel_locked", "retryOrderSync", { localOrderId: ORDER }, {
    uid: "user-2", set: failed({ cancellationOperationId: "op-1" }),
  });
  add("retry_refunding", "retryOrderSync", { localOrderId: ORDER }, { uid: "user-2", set: failed({ paymentStatus: "REFUNDING" }) });
  add("retry_package", "retryOrderSync", { localOrderId: ORDER }, { uid: "user-2", set: failed({ orderKind: "MEMBER_PACKAGE" }) });
  add("retry_internal_sale", "retryOrderSync", { localOrderId: ORDER }, { uid: "user-2", set: failed({ sendSaleToHk: false }) });
  add("retry_no_permission", "retryOrderSync", { localOrderId: ORDER }, { set: failed() });
  add("retry_other_warehouse", "retryOrderSync", { localOrderId: ORDER }, {
    uid: "user-2", set: failed({ warehouseId: OTHER_WAREHOUSE }),
  });
  add("retry_not_found", "retryOrderSync", { localOrderId: ORDER }, { uid: "user-2" });
  add("retry_bad_id", "retryOrderSync", { localOrderId: "ORD-1796266500000-ab12cd" }, { uid: "user-2" });

  // resolveVoucher
  add("resolve_free", "resolveVoucher", { code: "FREE0001X" });
  add("resolve_normalized", "resolveVoucher", { code: " free0001x;abc " });
  add("resolve_percent", "resolveVoucher", { code: "PCT0001" });
  add("resolve_ticket", "resolveVoucher", { code: "TIX0001VN" });
  add("resolve_not_found", "resolveVoucher", { code: "NOPE1234" });
  add("resolve_invalid", "resolveVoucher", { code: "AB" });
  add("resolve_not_string", "resolveVoucher", { code: 12345678 });
  add("resolve_used", "resolveVoucher", { code: "USED0001" });
  add("resolve_no_campaign_link", "resolveVoucher", { code: "FREE0001X" }, {
    set: { "marketing_voucher_codes/FREE0001X": code("") },
  });
  add("resolve_setting_missing", "resolveVoucher", { code: "FREE0001X" }, { set: { [settingPath(WAREHOUSE, "camp-free")]: null } });
  add("resolve_setting_no_product", "resolveVoucher", { code: "FREE0001X" }, {
    set: { [settingPath(WAREHOUSE, "camp-free")]: setting("camp-free", { product_id: 5 }) },
  });
  add("resolve_product_hidden", "resolveVoucher", { code: "FREE0001X" }, {
    set: { [settingPath(WAREHOUSE, "camp-free")]: setting("camp-free", { product_id: "p-hidden" }) },
  });
  add("resolve_product_missing", "resolveVoucher", { code: "FREE0001X" }, {
    set: { [settingPath(WAREHOUSE, "camp-free")]: setting("camp-free", { product_id: "p-ghost" }) },
  });
  add("resolve_campaign_expired", "resolveVoucher", { code: "FREE0001X" }, {
    set: { "marketing_voucher_campaigns/camp-free": campaign({ valid_to: "2026-12-02" }) },
  });
  add("resolve_setting_disabled", "resolveVoucher", { code: "FREE0001X" }, {
    set: { [settingPath(WAREHOUSE, "camp-free")]: setting("camp-free", { enabled: "true" }) },
  });
  add("resolve_vn_ticket", "resolveVoucher", { code: "TIX0001VN" }, { base: "vietnam" });
  add("resolve_vn_internal_value", "resolveVoucher", { code: "FREE0001X" }, {
    base: "vietnam", set: { [settingPath(WAREHOUSE, "camp-free")]: setting("camp-free", { product_id: "p-value" }) },
  });
  add("resolve_price_fallback", "resolveVoucher", { code: "FREE0001X" }, {
    set: { [settingPath(WAREHOUSE, "camp-free")]: setting("camp-free", { product_id: "p-string-price", quantity: "2" }) },
  });
  add("resolve_unauthenticated", "resolveVoucher", { code: "FREE0001X" }, { uid: null });
  add("resolve_payload_missing", "resolveVoucher", undefined);

  // listVoucherCodeFormats
  add("formats_basic", "listVoucherCodeFormats", { warehouseId: WAREHOUSE });
  add("formats_variants", "listVoucherCodeFormats", { warehouseId: WAREHOUSE }, {
    set: {
      "marketing_voucher_campaigns/camp-lower": campaign({ prefix: " free ", suffix: "y" }),
      [settingPath(WAREHOUSE, "camp-lower")]: setting("camp-lower"),
      "marketing_voucher_campaigns/camp-dup": campaign({ prefix: "FREE", suffix: "X" }),
      [settingPath(WAREHOUSE, "camp-dup")]: setting("camp-dup"),
      "marketing_voucher_campaigns/camp-a": campaign({ prefix: "A-1.", suffix: "" }),
      [settingPath(WAREHOUSE, "camp-a")]: setting("camp-a"),
      "marketing_voucher_campaigns/camp-off": campaign({ prefix: "OFF" }),
      [settingPath(WAREHOUSE, "camp-off")]: setting("camp-off", { enabled: false }),
      "marketing_voucher_campaigns/camp-gone": campaign({ prefix: "GONE" }),
      [settingPath(WAREHOUSE, "camp-gone")]: setting("camp-gone", { is_deleted: true }),
      "marketing_voucher_campaigns/camp-wrong-id": campaign({ prefix: "WRONG" }),
      "pos_voucher_campaign_settings/odd-id": setting("camp-wrong-id"),
      "marketing_voucher_campaigns/camp-paused": campaign({ prefix: "PAUSE", status: "PAUSED" }),
      [settingPath(WAREHOUSE, "camp-paused")]: setting("camp-paused"),
      "marketing_voucher_campaigns/camp-later": campaign({ prefix: "LATER", valid_from: "2026-12-04" }),
      [settingPath(WAREHOUSE, "camp-later")]: setting("camp-later"),
      "marketing_voucher_campaigns/camp-no-prefix": campaign({ prefix: 5 }),
      [settingPath(WAREHOUSE, "camp-no-prefix")]: setting("camp-no-prefix"),
      "marketing_voucher_campaigns/camp-no-suffix": without(campaign({ prefix: "NOSUF" }), "suffix"),
      [settingPath(WAREHOUSE, "camp-no-suffix")]: setting("camp-no-suffix"),
      [settingPath(WAREHOUSE, "camp-missing")]: setting("camp-missing"),
      "marketing_voucher_campaigns/camp-digits": campaign({ prefix: "9", suffix: "Z" }),
      [settingPath(WAREHOUSE, "camp-digits")]: setting("camp-digits"),
      "marketing_voucher_campaigns/camp-suffixes": campaign({ prefix: "PCT", suffix: "b" }),
      [settingPath(WAREHOUSE, "camp-suffixes")]: setting("camp-suffixes"),
    },
  });
  add("formats_none", "listVoucherCodeFormats", { warehouseId: WAREHOUSE }, {
    set: {
      [settingPath(WAREHOUSE, "camp-free")]: null, [settingPath(WAREHOUSE, "camp-pct")]: null,
      [settingPath(WAREHOUSE, "camp-ticket")]: null,
    },
  });
  add("formats_other_store_user", "listVoucherCodeFormats", { warehouseId: WAREHOUSE }, { uid: "user-4" });
  add("formats_viewer", "listVoucherCodeFormats", { warehouseId: WAREHOUSE }, { uid: "user-3" });
  add("formats_user_missing", "listVoucherCodeFormats", { warehouseId: WAREHOUSE }, { uid: "ghost" });

  return cases;
}

// ---------- Tình huống luật thuần ----------

function ruleCases() {
  const NaN_ = Number.NaN;
  const taxCases = [];
  for (const basePrice of [100000, 108000, 0, -1, NaN_, 13636.5, 99999.5]) {
    for (const sellingPrice of [108000, 100000, 15000, 0, 10.5, 1]) {
      for (const taxRate of [8, 10, 0, -5, NaN_, 1000, 3.3333, 12.5]) {
        for (const taxRateType of [1, 2, NaN_]) {
          const input = { basePrice, sellingPrice, taxRate, taxRateType };
          taxCases.push({ input: toFixture(input), expected: pure(() => productTax.resolveOrderItemTaxPricing(input)) });
        }
      }
    }
  }

  const groupInputs = [
    {}, { category: 3 }, { category: "3" }, { category: "x" }, { category: null }, { category: 4.5 },
    { typeId: " T-1 " }, { typeId: "" }, { typeId: 5, typeName: "Đồ  Uống" }, { typeName: "  ", subCategory: "Snack Ｂａｒ" },
    { typeId: "İstanbul" }, { typeName: "ΟΔΟΣ" }, { category: [3] }, { category: true }, { typeId: "A\tB C" },
  ];

  const availabilityProducts = [
    {}, { isEnabled: false }, { isEnabled: "false" }, { isOpenSales: false }, { isCategoryEnabled: false },
    { syncStatus: "disabled" }, { syncStatus: "DISABLED" }, { groupKey: "category:3:name:snack" }, { groupKey: "" },
    { category: 3, typeName: "Snack" }, { category: 3, typeName: "snack ", groupKey: 5 },
  ];
  const availabilitySettings = [
    undefined, {}, { disabled_product_ids: ["p-1"] }, { disabled_product_ids: "p-1" },
    { disabled_group_keys: ["category:3:name:snack", 5] }, { disabled_group_keys: ["category:0:ungrouped"] },
  ];

  const vietnamUpstreams = [
    undefined,
    { goodsName: "Ve", price: 100000, afterTaxPrice: 108000, category: 4 },
    { goodsName: "Nap", price: 200000, category: 10 },
    { goodsName: "Do an", price: 15000, category: 3 },
    { goodsName: "Ve chuoi", category: "4" },
  ];
  const vietnamSettings = [
    undefined,
    { version: 1, selling_price_vnd: 120000, vat_rate: "8%", effective_date: "2026-12-01", send_sale_to_hk: true, import_from_hk: true },
    { version: 2, selling_price_vnd: 120000, vat_rate: "10%", effective_date: "2026-12-03", send_sale_to_hk: false, import_from_hk: true },
    { version: 3, selling_price_vnd: 0, vat_rate: "KCT", effective_date: "2026-12-01", send_sale_to_hk: false, import_from_hk: false,
      local_product: { goodsName: "Rieng", category: 10 } },
    { version: 4, selling_price_vnd: 99999, vat_rate: "5%", effective_date: "2026-12-04", send_sale_to_hk: true },
    { version: 5, selling_price_vnd: 50000.5, vat_rate: "0%", effective_date: "2026-11-01" },
    { version: 6, selling_price_vnd: null, vat_rate: "KKKNT", effective_date: "2026-11-01", send_sale_to_hk: false,
      local_product: { goodsName: "Rieng 2", category: 4, price: 1 } },
    { selling_price_vnd: 30000, vat_rate: "8%", effective_date: "", send_sale_to_hk: true },
    { version: 7, selling_price_vnd: -1, vat_rate: "8%", effective_date: "2026-11-01" },
    { version: 8, selling_price_vnd: 30000, vat_rate: "9%", effective_date: "2026-11-01" },
    { version: 9, selling_price_vnd: 30000, vat_rate: "8%", effective_date: 20261101 },
  ];
  const vietnamCases = [];
  const memberCases = [];
  for (const settings of vietnamSettings) {
    memberCases.push({
      settings: toFixture(settings ?? null), business_date: "2026-12-03",
      expected: pure(() => vietnamPricing.resolveVietnamMemberSalePrice(settings, "2026-12-03")),
    });
    for (const upstream of vietnamUpstreams) {
      vietnamCases.push({
        upstream: toFixture(upstream ?? null), settings: toFixture(settings ?? null), business_date: "2026-12-03",
        expected: pure(() => vietnamPricing.resolveVietnamSaleProduct(upstream, settings, "2026-12-03")),
      });
    }
  }

  const resolutionCases = [];
  const goodCode = { campaign_id: "c", campaign_name: "Ten ma", reward_type: "FREE_ITEM", status: "AVAILABLE" };
  const goodCampaign = { name: "Chien dich", status: "ACTIVE", valid_from: "2026-12-01", valid_to: "2026-12-31" };
  const goodSetting = { enabled: true, product_id: "p-1", quantity: 1 };
  const goodProduct = { goodsName: "SP", price: 10000, afterTaxPrice: 10800, ticketsPerUnit: 2 };
  for (const [codeData, campaignData, settingData, productData] of [
    [goodCode, goodCampaign, goodSetting, goodProduct],
    [{ ...goodCode, status: " DISTRIBUTED " }, goodCampaign, goodSetting, goodProduct],
    [{ ...goodCode, status: "USED" }, goodCampaign, goodSetting, goodProduct],
    [{ ...goodCode, is_deleted: true }, goodCampaign, goodSetting, goodProduct],
    [goodCode, { ...goodCampaign, status: "active" }, goodSetting, goodProduct],
    [goodCode, { ...goodCampaign, valid_from: "2026-12-04" }, goodSetting, goodProduct],
    [goodCode, { ...goodCampaign, valid_to: "2026-12-02" }, goodSetting, goodProduct],
    [goodCode, { ...goodCampaign, valid_to: 20261231 }, goodSetting, goodProduct],
    [{ ...goodCode, reward_type: " FREE_TICKET " }, goodCampaign, goodSetting, goodProduct],
    [{ ...goodCode, reward_type: "CASH" }, goodCampaign, goodSetting, goodProduct],
    [goodCode, goodCampaign, { ...goodSetting, enabled: "true" }, goodProduct],
    [goodCode, goodCampaign, { ...goodSetting, is_deleted: true }, goodProduct],
    [goodCode, goodCampaign, { ...goodSetting, quantity: "3" }, goodProduct],
    [goodCode, goodCampaign, { ...goodSetting, quantity: 1.5 }, goodProduct],
    [goodCode, goodCampaign, goodSetting, { ...goodProduct, afterTaxPrice: 0 }],
    [goodCode, goodCampaign, goodSetting, { goodsName: "SP", price: 0, afterTaxPrice: 0 }],
    [goodCode, goodCampaign, goodSetting, { goodsName: "SP", price: "abc" }],
    [goodCode, goodCampaign, goodSetting, { name: "Ten khac", price: 5000, ticketsPerUnit: "3" }],
    [goodCode, goodCampaign, goodSetting, { price: -1 }],
    [{ ...goodCode, reward_type: "DISCOUNT_PERCENT", reward_value: 10 }, goodCampaign, goodSetting, goodProduct],
    [{ ...goodCode, reward_type: "DISCOUNT_PERCENT", reward_value: 0 }, { ...goodCampaign, reward_value: 30 }, goodSetting, goodProduct],
    [{ ...goodCode, reward_type: "DISCOUNT_PERCENT" }, goodCampaign, goodSetting, goodProduct],
    [{ ...goodCode, reward_type: "DISCOUNT_PERCENT", reward_value: 100 }, goodCampaign, goodSetting, goodProduct],
    [{ ...goodCode, reward_type: "DISCOUNT_PERCENT", reward_value: 100.5 }, goodCampaign, goodSetting, goodProduct],
    [{ ...goodCode, campaign_name: "" }, { ...goodCampaign, name: " " }, goodSetting, goodProduct],
  ]) {
    resolutionCases.push({
      code: codeData, campaign: campaignData, setting: settingData, product: productData, today: "2026-12-03",
      expected: pure(() => voucherResolution.buildVoucherResolution("CODE1", codeData, "c", campaignData, settingData, productData)),
    });
  }

  const item = (goodsId, price, quantity, goodsName = goodsId) => ({ goodsId, goodsName, price, quantity });
  const resolutionOf = (codeValue, rewardType, goodsId, quantity, rewardValue = 0) => ({
    code: codeValue, campaignId: "c", campaignName: "C", rewardType, rewardValue,
    product: { goodsId, goodsName: goodsId, price: 1, quantity },
  });
  const discountCases = [
    [[item("a", 15000, 2)], [resolutionOf("F1", "FREE_ITEM", "a", 1)]],
    [[item("a", 15000, 2)], [resolutionOf("F1", "FREE_ITEM", "a", 1), resolutionOf("F2", "FREE_ITEM", "a", 1)]],
    [[item("a", 15000, 1)], [resolutionOf("F1", "FREE_ITEM", "a", 1), resolutionOf("F2", "FREE_ITEM", "a", 1)]],
    [[item("a", 15000, 1)], [resolutionOf("F1", "FREE_ITEM", "b", 1)]],
    [[item("a", 15000, 1)], [resolutionOf("F1", "FREE_ITEM", "a", 2)]],
    [[item("a", 108000, 1), item("b", 15000, 2)], [resolutionOf("P1", "DISCOUNT_PERCENT", "a", 1, 10), resolutionOf("F1", "FREE_ITEM", "b", 1)]],
    [[item("a", 108000, 1)], [resolutionOf("P1", "DISCOUNT_PERCENT", "a", 1, 10), resolutionOf("P2", "DISCOUNT_PERCENT", "a", 1, 5)]],
    [[item("a", 999, 1)], [resolutionOf("P1", "DISCOUNT_PERCENT", "a", 1, 50)]],
    [[item("a", 10999.5, 1)], [resolutionOf("P1", "DISCOUNT_PERCENT", "a", 1, 15)]],
    [[item("a", 0.1, 3)], [resolutionOf("P1", "DISCOUNT_PERCENT", "a", 1, 33.3)]],
    [[item("a", 15000, 1)], [resolutionOf("F1", "FREE_ITEM", "a", 1), resolutionOf("P1", "DISCOUNT_PERCENT", "a", 1, 100)]],
    [[item("a", 15000, 1)], []],
    [[item("a", 1, 3)], [resolutionOf("P1", "DISCOUNT_PERCENT", "a", 1, 50)]],
    [[item("a", 5, 1)], [resolutionOf("P1", "DISCOUNT_PERCENT", "a", 1, 50)]],
    [[item("a", 7, 1)], [resolutionOf("P1", "DISCOUNT_PERCENT", "a", 1, 50)]],
  ].map(([items, resolutions]) => ({
    items, resolutions, expected: pure(() => voucherCalculation.calculateVoucherDiscount(items, resolutions)),
  }));

  const accessNows = [
    NOW, RealDate.UTC(2026, 11, 2, 17, 0, 0, 0), RealDate.UTC(2026, 11, 2, 16, 59, 59, 999), RealDate.UTC(2026, 11, 3, 16, 59, 59, 999),
  ];
  const permissionSets = [
    {}, { [WAREHOUSE]: { "pos.orders.read": true } }, { global: { "pos.orders.read": true } }, { global: { "*": true } },
    { [WAREHOUSE]: { "*": true } }, { [WAREHOUSE]: { "pos.orders.read_own_today": true } },
    { [WAREHOUSE]: { "pos.orders.read": "true" } }, { [OTHER_WAREHOUSE]: { "pos.orders.read": true } },
  ];
  const accessOrders = [
    { createdBy: "user-1", createdAt: "2026-12-03T02:00:00.000Z" },
    { createdBy: "user-1", createdAt: "2026-12-02T17:00:00.000Z" },
    { createdBy: "user-1", createdAt: "2026-12-02T16:59:59.999Z" },
    { createdBy: "user-1", createdAt: "2026-12-03T09:00:00+07:00" },
    { createdBy: "user-1", createdAt: "garbage" },
    { createdBy: "user-2", createdAt: "2026-12-03T02:00:00.000Z" },
    { createdAt: "2026-12-03T02:00:00.000Z" },
  ];
  const readCases = [];
  for (const nowMs of accessNows) {
    for (const permissions of permissionSets) {
      for (const orderData of accessOrders) {
        readCases.push({
          permissions, warehouse_id: WAREHOUSE, user_id: "user-1", order: orderData, now: iso(nowMs),
          can_read: reportAccess.canReadOrder(permissions, WAREHOUSE, "user-1", orderData, new RealDate(nowMs)),
          own_today: reportAccess.isOwnOrderToday("user-1", orderData, new RealDate(nowMs)),
        });
      }
    }
  }
  const ranges = [
    { startAt: "2026-12-02T17:00:00.000Z", endAt: "2026-12-03T17:00:00.000Z" },
    { startAt: "2026-12-02T16:59:59.999Z", endAt: "2026-12-03T17:00:00.000Z" },
    { startAt: "2026-12-03T00:00:00.000Z", endAt: "2026-12-03T17:00:00.001Z" },
    { startAt: "2026-12-03T05:00:00.000Z", endAt: "2026-12-03T05:00:00.000Z" },
    { startAt: "2026-12-03T05:00:00.000Z", endAt: "garbage" },
  ];
  const rangeCases = [];
  for (const nowMs of accessNows) {
    for (const permissions of permissionSets) {
      for (const range of ranges) {
        rangeCases.push({
          permissions, warehouse_id: WAREHOUSE, range, now: iso(nowMs),
          expected: reportAccess.canReadOrderRange(permissions, WAREHOUSE, range, new RealDate(nowMs)),
        });
      }
    }
  }

  const dayRangeCases = [
    NOW, RealDate.UTC(2026, 11, 2, 17, 0, 0, 0), RealDate.UTC(2026, 11, 2, 16, 59, 59, 999), RealDate.UTC(2026, 0, 1, 0, 0, 0, 0),
    RealDate.UTC(2024, 1, 28, 18, 0, 0, 0), RealDate.UTC(1999, 11, 31, 17, 30, 0, 0),
  ].map((nowMs) => ({ now: iso(nowMs), expected: orderHistoryRange.getCurrentVietnamDayRange(new RealDate(nowMs)) }));

  const retryOrders = [
    { status: "SYNC_FAILED" }, { status: "SYNC_FAILED", orderKind: "STANDARD" }, { status: "SYNC_FAILED", orderKind: "MEMBER_PACKAGE" },
    { status: "SYNC_FAILED", sendSaleToHk: false }, { status: "SYNC_FAILED", sendSaleToHk: "false" },
    { status: "SYNC_FAILED", syncStatus: "SKIPPED" }, { status: "SYNC_FAILED", syncStatus: "CANCELLED" },
    { status: "SYNC_FAILED", cancellationOperationId: "op" }, { status: "SYNC_FAILED", cancellationOperationId: "" },
    { status: "SYNC_FAILED", paymentStatus: "REFUND_UNKNOWN" }, { status: "SYNC_FAILED", paymentStatus: "PAID" },
    { status: "LOCAL_PAID" }, { status: "SYNC_FAILED", orderKind: null },
  ].map((orderData) => ({ order: orderData, expected: orderLifecycle.canQueueRemoteOrderRetry(orderData) }));

  const repriceOrders = [
    {}, { fixedTransferDetails: { status: "AWAITING_MANUAL_CONFIRMATION" } }, { fixedTransferDetails: { status: "CONFIRMED" } },
    { paymentDetails: { attempts: [] } }, { paymentDetails: { attempts: [{ status: "CREATING" }] } },
    { paymentDetails: { attempts: [{ status: "PAID" }] } }, { paymentDetails: { attempts: [{ status: "EXPIRED", paymentLinkId: "x" }] } },
    { paymentDetails: { attempts: [{ status: "CANCELLED", paymentLinkId: "x" }] } },
    { paymentDetails: { attempts: [{ status: "CANCELLED", paymentLinkId: "x", remoteCancellationConfirmed: true }] } },
    { paymentDetails: { attempts: [{ status: "CANCELLED", paymentLinkId: "" }] } },
    { paymentDetails: { attempts: [{ status: "FAILED" }, { status: "UNDERPAID" }] } },
    { paymentDetails: {} },
  ].map((orderData) => ({ order: orderData, expected: pure(() => orderFunctions.assertOrderCanBeRepriced(orderData)) }));

  const snapshotOrders = [
    paid(),
    without(paid(), "shopId", "paidAt", "paymentMethodId", "paymentMethodName", "discountAmount"),
    without(paid(), "createdAt"),
    paid({
      vouchers: [{ rewardType: "FREE_ITEM", discountAmount: 15000, product: { goodsId: "p-food" } }, { rewardType: "DISCOUNT_PERCENT", discountAmount: 10 }],
      items: [{ goodsId: "p-food", goodsName: "Nuoc", quantity: 1, price: 15000 }],
    }),
  ].map((orderData) => ({ order: orderData, expected: pure(() => invoiceSnapshot.buildInvoicePaymentSnapshot(orderData)) }));

  const luckyCases = [];
  const luckySettings = [
    null, { enabled: false, packageTicketCounts: { a: 2 } }, { enabled: true, packageTicketCounts: { a: 2, b: 0 } },
    { enabled: "yes", packageTicketCounts: { a: "3" } }, { enabled: 1, packageTicketCounts: {} }, { enabled: true },
    { enabled: true, packageTicketCounts: null }, { enabled: true, packageTicketCounts: "abc" },
    { enabled: true, packageTicketCounts: [7, 8] }, { enabled: true, packageTicketCounts: { a: null } },
  ];
  for (const settings of luckySettings) {
    for (const goodsId of ["a", "b", "0", "length", "constructor"]) {
      for (const category of [1, 2, 6, 3, Number.NaN, undefined]) {
        luckyCases.push({
          settings, goods_id: goodsId, category: category === undefined ? "undefined" : toFixture(category),
          expected: pure(() => {
            const count = luckyDrawPolicy.resolveLuckyDrawTicketCount(settings, goodsId, category);
            return typeof count === "function" ? "<function>" : count;
          }),
        });
      }
    }
  }

  return {
    tax_pricing: taxCases,
    group_key: groupInputs.map((input) => ({ input, expected: pure(() => productGrouping.buildProductGroupKey(input)) })),
    product_available: availabilityProducts.flatMap((product) => availabilitySettings.map((settings) => ({
      product_id: "p-1", product, settings: settings ?? null,
      expected: productVisibility.isProductAvailableForWarehouse("p-1", product, settings),
    }))),
    vietnam_sale_product: vietnamCases,
    vietnam_member_price: memberCases,
    vietnam_business_date: [NOW, RealDate.UTC(2026, 11, 2, 16, 59, 59, 999), RealDate.UTC(2026, 11, 2, 17, 0, 0, 0)]
      .map((nowMs) => ({ now: iso(nowMs), expected: vietnamPricing.vietnamBusinessDate(new RealDate(nowMs)) })),
    normalize_voucher_code: [
      "free0001x", " FREE0001X ", "FREE0001X;abc", "AB;CDEF", "ＦＲＥＥ０００１Ｘ", "free_0001", "ABC", "A".repeat(80),
      "A".repeat(81), "MÃ0001", "ß0001", "ﬀ0001", 12345, null, "", "ab-cd", "  ;ABCD",
    ].map((input) => ({ input, expected: pure(() => voucherResolution.normalizeVoucherCode(input)) })),
    voucher_resolution: resolutionCases,
    voucher_discount: discountCases,
    can_read_order: readCases,
    can_read_order_range: rangeCases,
    vietnam_day_range: dayRangeCases,
    can_queue_retry: retryOrders,
    reprice: repriceOrders,
    invoice_snapshot: snapshotOrders,
    lucky_draw_count: luckyCases,
    invoice_token: [TOKEN, "short", `${TOKEN}A`, `${"a".repeat(42)}=`, 5, null, "x".repeat(43)]
      .map((input) => ({ input, expected: invoiceToken.isInvoiceRequestToken(input) })),
  };
}

function jposCommit() {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

test("sinh bộ tình huống bán tiền mặt qua backend JJL", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const calls = [];
  for (const scenario of callCases()) {
    const documents = { ...BASES[scenario.base] };
    for (const [documentPath, data] of Object.entries(scenario.set)) {
      if (data === null) delete documents[documentPath];
      else documents[documentPath] = data;
    }
    await seed(documents);
    const before = await dump();
    random.seed = scenario.name;
    random.uuids = [];
    random.tokens = [];
    t.mock.timers.setTime(RealDate.parse(scenario.now));
    const expected = await invoke(clone(scenario.data ?? null), scenario.uid);
    const used = { uuids: random.uuids, tokens: random.tokens };
    random.seed = "";
    const writes = changes(before, await dump());
    calls.push({ ...clone(scenario), random: clone(used), expected, writes });
  }
  t.mock.timers.setTime(NOW);
  const rules = ruleCases();
  const byName = Object.fromEntries(calls.map((call) => [call.name, call]));

  // Vài điểm chắc chắn, để biết bộ sinh chạy đúng đường.
  assert.equal(byName.prepare_new_food.expected.result.status, "DRAFT");
  assert.ok(byName.prepare_new_food.writes[ordersAt(NEW_ORDER)]);
  assert.equal(byName.prepare_new_ticket_two.random.uuids.length, 4);
  assert.equal(byName.checkout_new_cash.expected.result.status, "LOCAL_PAID");
  assert.ok(byName.checkout_new_cash.writes[ordersAt(`${NEW_ORDER}/invoice_snapshots/payment`)]);
  assert.equal(byName.checkout_voucher_free_item.expected.result.totalAmount, 15000);
  assert.ok(byName.checkout_voucher_free_item.writes["audit_logs/pos-voucher-FREE0001X"]);
  assert.equal(byName.prepare_quote_changed.expected.error.details.reason, "ORDER_QUOTE_CHANGED");
  assert.deepEqual(Object.keys(byName.checkout_existing_paid.writes), []);
  assert.equal(byName.prepare_new_food.writes[ordersAt(NEW_ORDER)].hkCreateAttempted, false);
  assert.equal("hkCreateAttempted" in byName.checkout_existing_old_draft.writes[ordersAt(ORDER)], false);
  assert.equal(byName.retry_queued.expected.result.queued, true);
  assert.equal(byName.retry_queued.writes[ordersAt(ORDER)].sync.requiresHkReconciliation, false);
  assert.equal(byName.retry_unknown_create.expected.result.queued, false);
  assert.equal(byName.retry_unknown_create.writes[ordersAt(ORDER)].sync.requiresHkReconciliation, true);
  assert.deepEqual(Object.keys(byName.retry_already_waiting_for_hk_number.writes), []);
  assert.equal(byName.retry_device_other_store.expected.error.status, "PERMISSION_DENIED");
  assert.equal(byName.retry_link_not_needed.expected.error.message, "Đơn này không cần liên kết mã HK.");
  assert.equal(byName.orders_today_default_lead.expected.result.orders.length > 0, true);
  assert.equal(byName.formats_basic.expected.result.length, 3);
  // JPULSE chỉ cho tiền tố gồm A-Z, 0-9, ".", "-"; với các ký tự đó localeCompare khớp thứ tự mã ký tự.
  const prefixes = byName.formats_variants.expected.result.map((format) => format.prefix);
  assert.deepEqual(prefixes, [...prefixes].sort());

  const output = {
    source: {
      jpos_commit: jposCommit(),
      generator: "functions/test/posOrderScenarios.emulator.js",
      generated_at: iso(NOW),
      tz: process.env.TZ,
    },
    bases: BASES,
    rules,
    calls,
  };
  if (process.env.POS_ORDER_SCENARIOS_OUT) {
    fs.writeFileSync(process.env.POS_ORDER_SCENARIOS_OUT, `${JSON.stringify(output, null, 1)}\n`, "utf8");
  }
});
