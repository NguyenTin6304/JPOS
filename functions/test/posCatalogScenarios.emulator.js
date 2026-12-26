/* eslint-disable @typescript-eslint/no-require-imports */
// JJL bước C, đợt 5 phần 5.4 (bước đầu): sinh bộ tình huống danh mục bán và cài đặt phiếu bốc thăm qua backend để
// backend JJL phát lại (jjl-data-sync, api/tests/fixtures/pos_catalog_scenarios.json). 3 thao tác của
// getPosAuthSession: getProducts, getLuckyDrawSettings, saveLuckyDrawSettings.
//
// Chạy chính code JPOS đã build (lib/) trên Firestore emulator, không bao giờ trên project thật. Mỗi tình huống:
// Firestore trước (một nền cộng phần sửa), giờ đóng băng, đầu vào. Ghi lại: kết quả hay lỗi như khung callable trả, và
// các tài liệu bị ghi. Thêm ca luật thuần: kiểm cài đặt bốc thăm (normalizeLuckyDrawSettings) và isProductAvailable.
// Chạy với TZ=UTC như Cloud Functions, không có SHADOW_BACKEND_URL:
//
//   npm run build && TZ=UTC FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 GCLOUD_PROJECT=demo-jjl-pos-catalog \
//     POS_CATALOG_SCENARIOS_OUT=<file> node --test test/posCatalogScenarios.emulator.js
//
// Dữ liệu đều là dữ liệu giả (email đuôi example.invalid).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execSync } = require("node:child_process");

const PROJECT = "demo-jjl-pos-catalog";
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
const luckyDrawPolicy = require("../lib/luckyDraw/luckyDrawSettingsPolicy");
const productAvailability = require("../lib/services/productAvailability");

const EMULATOR_DOCUMENTS =
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`;

// 10:00 ngày 26/12/2026 giờ Việt Nam.
const NOW = RealDate.UTC(2026, 11, 26, 3, 0, 0, 0);
// Sát nửa đêm giờ Việt Nam: 23:59:59.999 ngày 26/12, và 00:00 ngày 27/12.
const BEFORE_MIDNIGHT = RealDate.UTC(2026, 11, 26, 16, 59, 59, 999);
const MIDNIGHT = RealDate.UTC(2026, 11, 26, 17, 0, 0, 0);
const iso = (ms) => new RealDate(ms).toISOString();
const WAREHOUSE = "wh-store-1";
const OTHER_WAREHOUSE = "wh-store-2";
const MAIN_WAREHOUSE = "wh-main";
const DEVICE = "device-1";
const CREDENTIAL = "credential-of-device-1";
const LUCKY_PATH = `pos_lucky_draw_settings/${WAREHOUSE}`;
const VIETNAM_STORE = `pos_vietnam_product_settings/${WAREHOUSE}`;
const VIETNAM_PRODUCTS = `${VIETNAM_STORE}/products`;

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const clone = (value) => JSON.parse(JSON.stringify(value));

/** Bỏ các khóa trong `keys` khỏi bản sao của `value` (trường thiếu hẳn, khác với null). */
function without(value, ...keys) {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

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

/** Kết quả hay lỗi của một hàm thuần; lỗi ghi tên lớp lỗi và câu báo (câu báo của luật kiểm là câu trả cho app). */
function pure(work) {
  try {
    return { result: toFixture(work()) };
  } catch (error) {
    return { error: { type: error?.constructor?.name ?? typeof error, message: String(error?.message ?? error) } };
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

function user(name, overrides = {}) {
  return {
    username: name,
    email: `${name.toLowerCase()}@example.invalid`,
    full_name: `Nguoi ${name}`,
    employee_id: `E-${name}`,
    status: "ACTIVE",
    is_deleted: false,
    workplace_facility_id: WAREHOUSE,
    mfa_enabled: false,
    ...overrides,
  };
}

function assignment(userId, roleId, warehouseId = WAREHOUSE, overrides = {}) {
  return {
    user_id: userId,
    warehouse_id: warehouseId,
    role_id: roleId,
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

function lucky(overrides = {}) {
  return {
    warehouseId: WAREHOUSE,
    enabled: true,
    paperSize: "POS80",
    programName: "Boc tham",
    ticketTitle: "Phieu",
    message: "Chuc mung",
    footerMessage: "Cam on",
    packageTicketCounts: { "p-member": 2, "p-souvenir-paid": 1 },
    version: 1,
    updatedAt: "2026-12-20T02:00:00.000Z",
    updatedByUid: "user-2",
    ...overrides,
  };
}

// Danh mục nhỏ: đủ các nhánh giá Việt Nam (vé 4, quà lưu niệm 10) và giá thành viên (gói, nhóm 1).
const PRODUCTS = {
  "p-food": {
    goodsName: "Nuoc suoi", price: 15000, afterTaxPrice: 16500, taxRate: 10, taxRateType: 1, category: 3,
    typeName: "Do uong", isEnabled: true, isOpenSales: true, isCategoryEnabled: true, syncStatus: "active",
    disabledReason: null, lastSyncAt: "2026-12-25T19:00:00.000Z", groupKey: "category:3:name:do uong",
  },
  "p-member": {
    goodsName: "Goi thanh vien", price: 500000, afterTaxPrice: 500000, taxRate: 0, category: 1,
    principalPoints: 500000, bonusPoints: 50000,
  },
  "p-member-blocked": { goodsName: "Goi chan", price: 300000, category: 1 },
  "p-member-free": { goodsName: "Goi 0 dong", price: 100000, category: 1 },
  "p-member-noversion": { goodsName: "Goi khong phien ban", price: 150000, category: 1 },
  "p-member-plain": { goodsName: "Goi khong cai dat", price: 250000, category: 1 },
  "p-member-unpriced": { goodsName: "Goi chua gia", price: 200000, category: 1 },
  "p-souvenir-free": { goodsName: "Qua tang", price: 0, afterTaxPrice: 0, category: 10 },
  "p-souvenir-paid": { goodsName: "Moc khoa", price: 50000, afterTaxPrice: 54000, taxRate: 8, category: 10 },
  "p-ticket": {
    goodsName: "Ve vao cong", price: 100000, afterTaxPrice: 108000, taxRate: 8, taxRateType: 1, category: 4,
    ticketsPerUnit: 2, typeId: "T-VE",
  },
  "p-ticket-blocked": { goodsName: "Ve chan", price: 50000, afterTaxPrice: 54000, category: 4 },
  "p-ticket-internal": {
    goodsName: "Ve noi bo HK", price: 70000, category: 4, isEnabled: false, syncStatus: "disabled",
    disabledReason: "product_disabled",
  },
  "p-ticket-late": {
    goodsName: "Ve toi", price: 80000, afterTaxPrice: 86400, taxRate: 8, taxRateType: 1, category: 4, ticketsPerUnit: 1,
  },
  "p-value": { goodsName: "Qua luu niem HK", price: 200000, category: 10 },
};

// Giá bán riêng ở Việt Nam của kho thử (collection con `products`).
const VIETNAM_SETTINGS = {
  "p-food": {
    version: 9, selling_price_vnd: 99999, vat_rate: "8%", effective_date: "2026-12-01", send_sale_to_hk: false,
    import_from_hk: true,
  },
  "p-local-hk": {
    version: 1, selling_price_vnd: 30000, vat_rate: "5%", effective_date: "2026-12-20", send_sale_to_hk: true,
    import_from_hk: true, local_product: { goodsName: "Chi co o VN", category: 4 },
  },
  "p-local-noversion": {
    selling_price_vnd: 40000, vat_rate: "0%", effective_date: "2026-12-01", send_sale_to_hk: false,
    import_from_hk: false, local_product: { goodsName: "Khong phien ban", category: 4 },
  },
  "p-local-only": {
    version: 1, selling_price_vnd: 30000, vat_rate: "5%", effective_date: "2026-12-20", send_sale_to_hk: false,
    import_from_hk: false, local_product: { goodsName: "Ve noi bo", category: 4, price: 0, ticketsPerUnit: 1 },
  },
  "p-member": {
    version: 2, selling_price_vnd: 450000, vat_rate: "0%", effective_date: "2026-11-01", send_sale_to_hk: true,
    import_from_hk: true,
  },
  "p-member-blocked": {
    version: 1, selling_price_vnd: 300000, vat_rate: "0%", effective_date: "2026-11-01", send_sale_to_hk: false,
    import_from_hk: true,
  },
  "p-member-free": {
    version: 1, selling_price_vnd: 0, vat_rate: "0%", effective_date: "2026-11-01", send_sale_to_hk: true,
    import_from_hk: true,
  },
  "p-member-noversion": {
    selling_price_vnd: 160000, vat_rate: "10%", effective_date: "2026-11-01", send_sale_to_hk: true, import_from_hk: true,
  },
  "p-member-unpriced": {
    version: 7, selling_price_vnd: 210000, vat_rate: "9%", effective_date: "2026-11-01", send_sale_to_hk: true,
    import_from_hk: true,
  },
  "p-souvenir-free": {
    version: 5, selling_price_vnd: 0, vat_rate: "10%", effective_date: "2026-12-01", send_sale_to_hk: true,
    import_from_hk: true,
  },
  "p-ticket": {
    version: 3, selling_price_vnd: 120000, vat_rate: "8%", effective_date: "2026-12-01", send_sale_to_hk: true,
    import_from_hk: true,
  },
  "p-ticket-blocked": {
    version: 1, selling_price_vnd: null, vat_rate: null, effective_date: null, send_sale_to_hk: false,
    import_from_hk: true,
  },
  "p-ticket-internal": {
    version: 2, selling_price_vnd: 75000, vat_rate: "10%", effective_date: "2026-12-26", send_sale_to_hk: false,
    import_from_hk: true,
  },
  "p-ticket-late": {
    version: 4, selling_price_vnd: 90000, vat_rate: "8%", effective_date: "2026-12-27", send_sale_to_hk: true,
    import_from_hk: true,
  },
  "p-value": {
    version: 1, selling_price_vnd: 200000, vat_rate: "KCT", effective_date: "2026-12-26", send_sale_to_hk: false,
    import_from_hk: false, local_product: { goodsName: "Qua luu niem VN", category: 10, price: 0, typeName: "Qua" },
  },
};

// Danh mục lạ: từng lý do bỏ sản phẩm, từng cách đổi kiểu. Mã "10", "9", "A-upper", "a-lower" để thấy thứ tự theo mã
// tài liệu như Firestore trả.
const EDGE_PRODUCTS = {
  "10": { goodsName: "Ma so 10", price: 1000, category: 3 },
  "9": { goodsName: "Ma so 9", price: 1000, category: 3 },
  "A-upper": { goodsName: "Chu hoa", price: 1000, category: 3 },
  "a-lower": { goodsName: "Chu thuong", price: 1000, category: 3 },
  "e-after-negative": { goodsName: "Sau thue am", price: 10000, afterTaxPrice: -1, category: 3 },
  "e-after-negative-free": { goodsName: "Mien phi sau thue am", price: 0, afterTaxPrice: -5, category: 3 },
  "e-after-text": { goodsName: "Sau thue chu", price: 10000, afterTaxPrice: "abc", category: 3 },
  "e-after-zero": { goodsName: "Sau thue 0", price: 10000, afterTaxPrice: 0, category: 3 },
  "e-category-missing": { goodsName: "Thieu nhom", price: 1000 },
  "e-category-null": { goodsName: "Nhom null", price: 1000, category: null },
  "e-category-off": { goodsName: "Nhom tat", price: 1000, category: 3, isCategoryEnabled: false },
  "e-category-text": { goodsName: "Nhom chu", price: 1000, category: "abc" },
  "e-closed": { goodsName: "Ngung ban", price: 1000, category: 3, isOpenSales: false },
  "e-colors": {
    goodsName: "Mau", price: 1000, category: 3, foreColor: 0, backColor: "red", typeId: 77, giftNo: true,
    typeName: ["a", "b"],
  },
  "e-deleted": { goodsName: "Da xoa", price: 1000, category: 3, is_deleted: true },
  "e-deleted-text": { goodsName: "Xoa dang chu", price: 1000, category: 3, is_deleted: "true" },
  "e-description-timestamp": {
    goodsName: "Mo ta ngay", price: 1000, category: 3, description: { $timestamp: "2026-12-25T10:00:00.000Z" },
  },
  "e-disabled": { goodsName: "Tat", price: 1000, category: 3, isEnabled: false },
  "e-empty-objects": {
    goodsName: "Rong", price: 1000, category: 3, subCategory: {}, description: { $double: "NaN" },
  },
  "e-enabled-null": {
    goodsName: "Bat null", price: 1000, category: 3, isEnabled: null, isOpenSales: 0, isCategoryEnabled: "",
  },
  "e-free": { goodsName: "Mien phi", price: 0, afterTaxPrice: 0, category: 3 },
  "e-full": {
    goodsName: "Day du", description: "Mo ta", price: 15000, afterTaxPrice: 16500, taxRate: 10, taxRateType: 1,
    category: 3, subCategory: "Nuoc", typeId: "T-DU", foreColor: "#ffffff", backColor: "#000000", principalPoints: 10,
    bonusPoints: 2, ticketsPerUnit: 0, amount: 1, giftNo: "G1", typeName: "Do uong", groupKey: "category:3:id:t-du",
    isEnabled: true, isOpenSales: true, isCategoryEnabled: true, syncStatus: "active", disabledReason: null,
    lastSyncAt: "2026-12-25T19:00:00.000Z", extraField: "bo qua",
  },
  "e-groupkey-empty": { goodsName: "Khoa rong", price: 1000, category: 3, groupKey: "", typeName: " Snack  Box " },
  "e-groupkey-number": { goodsName: "Khoa so", price: 1000, category: 3, groupKey: 5, syncStatus: 0, disabledReason: "" },
  "e-minimal": { goodsName: "Toi gian", price: 1000, category: 2 },
  "e-name-empty": { goodsName: "", price: 1000, category: 3 },
  "e-name-missing": { price: 1000, category: 3 },
  "e-name-number": { goodsName: 123, price: 1000, category: 3 },
  "e-name-object": { goodsName: { vi: "Ten" }, price: 1000, category: 3 },
  "e-name-zero": { goodsName: 0, price: 1000, category: 3 },
  "e-price-array": { goodsName: "Gia mang", price: [12000], category: 3 },
  "e-price-blank": { goodsName: "Gia rong", price: "", category: 3 },
  "e-price-bool": { goodsName: "Gia dung sai", price: true, category: 3 },
  "e-price-fraction": { goodsName: "Gia le", price: 10000.5, afterTaxPrice: 10999.5, category: 3 },
  "e-price-infinite": { goodsName: "Gia vo han", price: { $double: "Infinity" }, category: 3 },
  // Giá không hữu hạn nhưng giá sau thuế dương: `afterTaxPrice` lấy giá đã lưu, nên chỉ `!Number.isFinite(price)` loại.
  "e-price-infinite-after": {
    goodsName: "Gia vo han co sau thue", price: { $double: "Infinity" }, afterTaxPrice: 11000, category: 3,
  },
  "e-price-missing": { goodsName: "Thieu gia", category: 3 },
  "e-price-missing-after": { goodsName: "Thieu gia co sau thue", afterTaxPrice: 11000, category: 3 },
  "e-price-nan": { goodsName: "Gia NaN", price: { $double: "NaN" }, category: 3 },
  "e-price-text-after": { goodsName: "Gia chu co sau thue", price: "abc", afterTaxPrice: 11000, category: 3 },
  "e-price-negative": { goodsName: "Gia am", price: -5, category: 3 },
  "e-price-null": { goodsName: "Gia null", price: null, category: 3 },
  "e-souvenir-free": { goodsName: "Qua 0 dong", price: 0, afterTaxPrice: 0, category: 10 },
  "e-souvenir-paid": { goodsName: "Qua co gia", price: 50000, afterTaxPrice: 54000, category: 10 },
  "e-souvenir-text": { goodsName: "Qua nhom chu", price: 0, category: "10" },
  "e-string-price": { goodsName: "Gia chuoi", price: "25000", afterTaxPrice: " 27000 ", taxRate: "8", category: "2" },
  "e-sync-disabled": { goodsName: "Dong bo tat", price: 1000, category: 3, syncStatus: "disabled" },
  "e-sync-other": { goodsName: "Dong bo la", price: 1000, category: 3, syncStatus: "paused", disabledReason: "sales_disabled" },
  "e-tax-calc": { goodsName: "Thue tinh", price: 10000, afterTaxPrice: 10800, category: 3 },
  "e-tax-negative": { goodsName: "Thue am", price: 20000, afterTaxPrice: 21000, taxRate: -5, category: 3 },
  "e-tax-negative-price": { goodsName: "Thue gia am", price: -100, afterTaxPrice: 50, category: 3 },
  "e-tax-zero-stored": { goodsName: "Thue 0 ghi san", price: 1000, afterTaxPrice: 1100, taxRate: 0, category: 3 },
  "e-tax-text": { goodsName: "Thue chu", price: 20000, afterTaxPrice: 21600, taxRate: "8", taxRateType: "2", category: 3 },
  "e-tax-third": { goodsName: "Thue le", price: 30000, afterTaxPrice: 31000, category: 3 },
  "e-taxtype-odd": { goodsName: "Loai thue la", price: 1000, taxRate: 0, taxRateType: 3, category: 3 },
  "e-taxtype-text": { goodsName: "Loai thue chu", price: 1000, taxRate: 0, taxRateType: "abc", category: 3 },
  "e-text-objects": {
    goodsName: "Doi tuong", price: 1000, category: 3, description: { x: 1 }, subCategory: ["x"],
    lastSyncAt: { $timestamp: "2026-12-25T10:00:00.000Z" },
  },
  "e-tickets": {
    goodsName: "Ve so le", price: 1000, category: 4, ticketsPerUnit: 1.5, principalPoints: "15", bonusPoints: -1,
    amount: "abc",
  },
  "e-tickets-negative": {
    goodsName: "Ve am", price: 1000, category: 4, ticketsPerUnit: -1, principalPoints: { $double: "Infinity" },
    amount: -2.5,
  },
  "e-tickets-negative-zero": { goodsName: "Ve am 0", price: 1000, category: 4, ticketsPerUnit: { $double: "-0" } },
  "e-tickets-null": {
    goodsName: "Ve null", price: 1000, category: 4, ticketsPerUnit: null, bonusPoints: [3], amount: "",
  },
  "e-tickets-text": {
    goodsName: "Ve chu", price: 1000, category: 4, ticketsPerUnit: "3", principalPoints: null, bonusPoints: "",
    amount: null,
  },
};

const at = (prefix, entries) => Object.fromEntries(Object.entries(entries).map(([id, data]) => [`${prefix}/${id}`, data]));

function baseState() {
  return {
    "users/user-1": user("Cashier"),
    "users/user-2": user("Manager"),
    "users/user-3": user("Owner"),
    "users/user-4": user("Regional"),
    "users/user-5": user("Other.Store"),
    "users/user-6": user("Settings.Only"),
    "users/user-7": user("Suspended", { status: "SUSPENDED" }),
    "users/user-8": without(user("Invalid"), "employee_id"),
    "users/user-9": user("Text.Permission"),
    "users/user-10": user("Global.Settings"),
    "users/user-11": user("Deleted.Role"),
    "users/user-12": user("Expired"),
    "roles/cashier": { is_deleted: false, permissions: { "pos.login": true, "pos.sales.create": true } },
    "roles/manager": { is_deleted: false, permissions: { "pos.login": true, "pos.settings.manage": true } },
    "roles/owner": { is_deleted: false, permissions: { "*": true } },
    "roles/settings-only": { is_deleted: false, permissions: { "pos.settings.manage": true } },
    "roles/manager-text": { is_deleted: false, permissions: { "pos.login": true, "pos.settings.manage": "true" } },
    "roles/deleted-manager": { is_deleted: true, permissions: { "pos.login": true, "pos.settings.manage": true } },
    "user_warehouse_roles/assign-1": assignment("user-1", "cashier"),
    "user_warehouse_roles/assign-2": assignment("user-2", "manager"),
    "user_warehouse_roles/assign-3": assignment("user-3", "owner"),
    "user_warehouse_roles/assign-4": assignment("user-4", "manager", null),
    "user_warehouse_roles/assign-5": assignment("user-5", "manager", OTHER_WAREHOUSE),
    "user_warehouse_roles/assign-6": assignment("user-6", "settings-only"),
    "user_warehouse_roles/assign-7": assignment("user-7", "manager"),
    "user_warehouse_roles/assign-8": assignment("user-8", "manager"),
    "user_warehouse_roles/assign-9": assignment("user-9", "manager-text"),
    "user_warehouse_roles/assign-10a": assignment("user-10", "cashier"),
    "user_warehouse_roles/assign-10b": assignment("user-10", "settings-only", null),
    "user_warehouse_roles/assign-11a": assignment("user-11", "cashier"),
    "user_warehouse_roles/assign-11b": assignment("user-11", "deleted-manager"),
    "user_warehouse_roles/assign-12": assignment("user-12", "manager", WAREHOUSE, { valid_until: "2026-12-25" }),
    [`warehouses/${WAREHOUSE}`]: {
      name: "Landmark Store", code: "LM81", type: "STORE", status: "ACTIVE", is_deleted: false, address: "Q1",
    },
    [`warehouses/${OTHER_WAREHOUSE}`]: { name: "Beta Store", code: "BT01", type: "STORE", status: "ACTIVE", is_deleted: false },
    [`warehouses/${MAIN_WAREHOUSE}`]: { name: "Kho Tong", code: "K0001", type: "MAIN", status: "ACTIVE", is_deleted: false },
    [`pos_devices/${DEVICE}`]: device(),
    ...at("jpos_products", PRODUCTS),
    [LUCKY_PATH]: lucky(),
    // Kho tắt giá Việt Nam: collection con vẫn có tài liệu, JPOS không đọc.
    [VIETNAM_STORE]: { enabled: false, member_packages_enabled: true },
    ...at(VIETNAM_PRODUCTS, VIETNAM_SETTINGS),
  };
}

function vietnamState() {
  return { ...baseState(), [VIETNAM_STORE]: { enabled: true, member_packages_enabled: true } };
}

function catalogState() {
  return { ...baseState(), ...at("jpos_products", EDGE_PRODUCTS) };
}

const BASES = { base: baseState(), vietnam: vietnamState(), catalog: catalogState() };

// ---------- Tình huống gọi hàm ----------

const settingsInput = (overrides = {}) => ({
  warehouseId: WAREHOUSE,
  enabled: true,
  paperSize: "POS80",
  programName: "Boc tham Tet",
  ticketTitle: "Phieu boc tham",
  message: "Chuc mung nam moi",
  footerMessage: "Cam on quy khach",
  packageTicketCounts: { "p-member": 3, "p-souvenir-paid": 1 },
  ...overrides,
});

// Chuỗi dài đúng `length` đơn vị UTF-16; `emoji` thêm một ký tự 2 đơn vị ở cuối.
const text = (length, emoji = false) => (emoji ? `${"x".repeat(length - 2)}😀` : "x".repeat(length));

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
  const products = (name, options = {}) => add(name, "getProducts", undefined, options);
  const read = (name, payload, options = {}) => add(name, "getLuckyDrawSettings", payload, options);
  const save = (name, payload, options = {}) => add(name, "saveLuckyDrawSettings", payload, { uid: "user-2", ...options });
  const versioned = (version) => ({ [LUCKY_PATH]: lucky({ version }) });

  // getProducts: danh mục, giá Việt Nam, giá thành viên.
  products("products_base");
  products("products_catalog_edges", { base: "catalog" });
  products("products_vietnam", { base: "vietnam" });
  products("products_vietnam_member_off", {
    base: "vietnam", set: { [VIETNAM_STORE]: { enabled: true, member_packages_enabled: false } },
  });
  products("products_vietnam_member_text", {
    base: "vietnam", set: { [VIETNAM_STORE]: { enabled: true, member_packages_enabled: "true" } },
  });
  products("products_vietnam_enabled_text", {
    base: "vietnam", set: { [VIETNAM_STORE]: { enabled: "true", member_packages_enabled: true } },
  });
  products("products_vietnam_store_missing", { base: "vietnam", set: { [VIETNAM_STORE]: null } });
  products("products_vietnam_store_empty", { base: "vietnam", set: { [VIETNAM_STORE]: {} } });
  products("products_vietnam_before_midnight", { base: "vietnam", now: BEFORE_MIDNIGHT });
  products("products_vietnam_midnight", { base: "vietnam", now: MIDNIGHT });
  products("products_vietnam_other_store_device", {
    base: "vietnam",
    set: {
      [`pos_devices/${DEVICE}`]: device({ warehouse_id: OTHER_WAREHOUSE }),
      [`pos_vietnam_product_settings/${OTHER_WAREHOUSE}`]: { enabled: true, member_packages_enabled: true },
      [`pos_vietnam_product_settings/${OTHER_WAREHOUSE}/products/p-ticket`]: {
        version: 8, selling_price_vnd: 130000, vat_rate: "10%", effective_date: "2026-12-01", send_sale_to_hk: true,
        import_from_hk: true,
      },
    },
  });
  products("products_empty", {
    set: Object.fromEntries(Object.keys(PRODUCTS).map((id) => [`jpos_products/${id}`, null])),
  });
  products("products_empty_vietnam_local_only", {
    base: "vietnam", set: Object.fromEntries(Object.keys(PRODUCTS).map((id) => [`jpos_products/${id}`, null])),
  });
  // getProducts không nạp phiên thu ngân: uid không có hồ sơ vẫn lấy được danh mục.
  products("products_user_without_profile", { uid: "user-missing" });
  products("products_payload_same_store", { data: { device_auth: deviceAuth(), action: "getProducts", payload: { warehouseId: WAREHOUSE } } });
  products("products_payload_other_store", {
    data: { device_auth: deviceAuth(), action: "getProducts", payload: { warehouseId: OTHER_WAREHOUSE } },
  });
  products("products_payload_store_number", {
    data: { device_auth: deviceAuth(), action: "getProducts", payload: { warehouseId: 5 } },
  });
  products("products_unauthenticated", { uid: null });
  products("products_device_missing", { set: { [`pos_devices/${DEVICE}`]: null } });
  products("products_device_disabled", { set: { [`pos_devices/${DEVICE}`]: device({ status: "DISABLED" }) } });
  products("products_device_wrong_credential", {
    data: { device_auth: deviceAuth({ device_credential: "wrong" }), action: "getProducts" },
  });

  // getLuckyDrawSettings
  read("read_existing", { warehouseId: WAREHOUSE });
  read("read_missing", { warehouseId: WAREHOUSE }, { set: { [LUCKY_PATH]: null } });
  read("read_empty_document", { warehouseId: WAREHOUSE }, { set: { [LUCKY_PATH]: {} } });
  read("read_typed_values", { warehouseId: WAREHOUSE }, {
    set: {
      [LUCKY_PATH]: lucky({
        updatedAt: { $timestamp: "2026-12-20T02:00:00.123Z" }, version: 2.5, packageTicketCounts: { "p-member": "2" },
        note: null, tags: ["a", 1],
      }),
    },
  });
  read("read_manager", { warehouseId: WAREHOUSE }, { uid: "user-2" });
  read("read_owner", { warehouseId: WAREHOUSE }, { uid: "user-3" });
  read("read_global", { warehouseId: WAREHOUSE }, { uid: "user-4" });
  read("read_global_settings", { warehouseId: WAREHOUSE }, { uid: "user-10" });
  read("read_extra_fields", { warehouseId: WAREHOUSE, enabled: false, other: 1 });
  read("read_payload_missing", undefined);
  read("read_payload_null", null);
  read("read_payload_array", [WAREHOUSE]);
  read("read_payload_string", WAREHOUSE);
  read("read_warehouse_missing", {});
  read("read_warehouse_null", { warehouseId: null });
  read("read_warehouse_number", { warehouseId: 5 });
  read("read_warehouse_blank", { warehouseId: "   " });
  read("read_warehouse_spaces", { warehouseId: ` ${WAREHOUSE} ` });
  read("read_warehouse_other", { warehouseId: OTHER_WAREHOUSE });
  read("read_no_access", { warehouseId: WAREHOUSE }, { uid: "user-5" });
  read("read_no_login", { warehouseId: WAREHOUSE }, { uid: "user-6" });
  read("read_expired_assignment", { warehouseId: WAREHOUSE }, { uid: "user-12" });
  read("read_store_inactive", { warehouseId: WAREHOUSE }, {
    set: {
      [`warehouses/${WAREHOUSE}`]: {
        name: "Landmark Store", code: "LM81", type: "STORE", status: "INACTIVE", is_deleted: false,
      },
    },
  });
  read("read_other_store_device", { warehouseId: OTHER_WAREHOUSE }, {
    uid: "user-5", set: { [`pos_devices/${DEVICE}`]: device({ warehouse_id: OTHER_WAREHOUSE }) },
  });
  read("read_other_store_device_no_access", { warehouseId: OTHER_WAREHOUSE }, {
    set: { [`pos_devices/${DEVICE}`]: device({ warehouse_id: OTHER_WAREHOUSE }) },
  });
  read("read_main_store_device", { warehouseId: MAIN_WAREHOUSE }, {
    uid: "user-4", set: { [`pos_devices/${DEVICE}`]: device({ warehouse_id: MAIN_WAREHOUSE }) },
  });
  read("read_user_missing", { warehouseId: WAREHOUSE }, { uid: "user-missing" });
  read("read_user_suspended", { warehouseId: WAREHOUSE }, { uid: "user-7" });
  read("read_user_invalid", { warehouseId: WAREHOUSE }, { uid: "user-8" });
  read("read_unauthenticated", { warehouseId: WAREHOUSE }, { uid: null });
  read("read_device_missing", { warehouseId: WAREHOUSE }, { set: { [`pos_devices/${DEVICE}`]: null } });

  // saveLuckyDrawSettings: quyền
  save("save_manager", settingsInput());
  save("save_owner", settingsInput(), { uid: "user-3" });
  save("save_global", settingsInput(), { uid: "user-4" });
  save("save_global_settings", settingsInput(), { uid: "user-10" });
  save("save_cashier", settingsInput(), { uid: "user-1" });
  save("save_permission_text", settingsInput(), { uid: "user-9" });
  save("save_deleted_role", settingsInput(), { uid: "user-11" });
  save("save_no_access", settingsInput(), { uid: "user-5" });
  save("save_no_login", settingsInput(), { uid: "user-6" });
  save("save_expired_assignment", settingsInput(), { uid: "user-12" });
  save("save_user_missing", settingsInput(), { uid: "user-missing" });
  save("save_user_suspended", settingsInput(), { uid: "user-7" });
  save("save_user_invalid", settingsInput(), { uid: "user-8" });
  save("save_unauthenticated", settingsInput(), { uid: null });
  save("save_device_disabled", settingsInput(), { set: { [`pos_devices/${DEVICE}`]: device({ status: "DISABLED" }) } });
  save("save_other_store_device", settingsInput({ warehouseId: OTHER_WAREHOUSE }), {
    uid: "user-5", set: { [`pos_devices/${DEVICE}`]: device({ warehouse_id: OTHER_WAREHOUSE }) },
  });
  // Dữ liệu sai báo trước khi xét quyền: thu ngân không có quyền vẫn nhận lỗi dữ liệu.
  save("save_invalid_before_permission", settingsInput({ paperSize: "A4" }), { uid: "user-1" });
  save("save_invalid_before_session", settingsInput({ programName: "" }), { uid: "user-missing" });

  // saveLuckyDrawSettings: kiểm dữ liệu
  save("save_payload_missing", undefined);
  save("save_payload_null", null);
  save("save_payload_array", []);
  save("save_payload_string", "x");
  save("save_payload_number", 5);
  save("save_paper_missing", settingsInput({ paperSize: undefined }));
  save("save_paper_a4", settingsInput({ paperSize: "A4" }));
  save("save_paper_lowercase", settingsInput({ paperSize: "pos80" }));
  save("save_paper_spaces", settingsInput({ paperSize: " POS80" }));
  save("save_paper_pos58", settingsInput({ paperSize: "POS58" }));
  save("save_paper_pos82", settingsInput({ paperSize: "POS82" }));
  save("save_paper_before_warehouse", settingsInput({ paperSize: "A4", warehouseId: 5 }));
  save("save_warehouse_number", settingsInput({ warehouseId: 5 }));
  save("save_warehouse_missing", settingsInput({ warehouseId: undefined }));
  save("save_warehouse_null", settingsInput({ warehouseId: null }));
  save("save_warehouse_empty", settingsInput({ warehouseId: "" }));
  save("save_warehouse_spaces", settingsInput({ warehouseId: ` ${WAREHOUSE}` }));
  save("save_warehouse_other", settingsInput({ warehouseId: OTHER_WAREHOUSE }));
  save("save_program_missing", settingsInput({ programName: undefined }));
  save("save_program_blank", settingsInput({ programName: " \t\n " }));
  save("save_program_number", settingsInput({ programName: 5 }));
  save("save_program_100", settingsInput({ programName: text(100) }));
  save("save_program_101", settingsInput({ programName: text(101) }));
  save("save_program_emoji_100", settingsInput({ programName: text(100, true) }));
  save("save_program_emoji_101", settingsInput({ programName: text(101, true) }));
  save("save_program_trimmed", settingsInput({ programName: `\u00a0\ufeff ${text(100)} \u3000\u2028` }));
  save("save_program_not_spaces", settingsInput({ programName: "\u180e\u200b" }));
  save("save_program_before_title", settingsInput({ programName: "", ticketTitle: "" }));
  save("save_title_80", settingsInput({ ticketTitle: text(80) }));
  save("save_title_81", settingsInput({ ticketTitle: text(81) }));
  save("save_message_240", settingsInput({ message: text(240) }));
  save("save_message_241", settingsInput({ message: text(241) }));
  save("save_footer_160", settingsInput({ footerMessage: text(160) }));
  save("save_footer_161", settingsInput({ footerMessage: text(161) }));
  save("save_footer_missing", settingsInput({ footerMessage: undefined }));
  save("save_counts_missing", settingsInput({ packageTicketCounts: undefined }));
  save("save_counts_null", settingsInput({ packageTicketCounts: null }));
  save("save_counts_array", settingsInput({ packageTicketCounts: [1, 2] }));
  save("save_counts_string", settingsInput({ packageTicketCounts: "p-member:3" }));
  save("save_counts_zero", settingsInput({ packageTicketCounts: 0 }));
  save("save_counts_empty", settingsInput({ packageTicketCounts: {} }));
  save("save_counts_goods_blank", settingsInput({ packageTicketCounts: { "p-member": 1, "  ": 1 } }));
  save("save_counts_goods_128", settingsInput({ packageTicketCounts: { [text(128)]: 1 } }));
  save("save_counts_goods_129", settingsInput({ packageTicketCounts: { [text(129)]: 1 } }));
  save("save_counts_goods_trimmed", settingsInput({ packageTicketCounts: { " p-member ": 4 } }));
  save("save_counts_51", settingsInput({ packageTicketCounts: { "p-member": 51 } }));
  save("save_counts_negative", settingsInput({ packageTicketCounts: { "p-member": -1 } }));
  save("save_counts_fraction", settingsInput({ packageTicketCounts: { "p-member": 1.5 } }));
  save("save_counts_text_bad", settingsInput({ packageTicketCounts: { "p-member": "abc" } }));
  save("save_counts_object", settingsInput({ packageTicketCounts: { "p-member": {} } }));
  save("save_counts_array_two", settingsInput({ packageTicketCounts: { "p-member": [1, 2] } }));
  save("save_counts_coerced", settingsInput({
    packageTicketCounts: {
      "c-zero": 0, "c-text": "7", "c-text-spaces": " 8 ", "c-empty": "", "c-null": null, "c-true": true,
      "c-false": false, "c-array-empty": [], "c-array-one": [3], "c-array-text": ["4"], "c-hex": "0x10", "c-exp": "1e1",
      "c-minus-zero": "-0", "c-fifty": 50,
    },
  }));
  // Khóa dạng số lên trước khóa thường: khóa "7" (số phiếu sai) được xét trước khóa trống.
  save("save_counts_numeric_key_first", settingsInput({ packageTicketCounts: { "  ": 1, "7": 99 } }));
  // Hai mã trùng sau khi cắt: giữ mã duyệt sau. "5" duyệt trước " 5" vì là khóa dạng số.
  save("save_counts_duplicates", settingsInput({ packageTicketCounts: { " p-a": 1, "p-a ": 2, " 5": 3, "5": 4 } }));
  save("save_counts_numeric_output", settingsInput({ packageTicketCounts: { b: 1, " 3": 2, "12": 5 } }));

  // saveLuckyDrawSettings: giá trị khác
  save("save_enabled_text", settingsInput({ enabled: "true" }));
  save("save_enabled_one", settingsInput({ enabled: 1 }));
  save("save_enabled_missing", settingsInput({ enabled: undefined }));
  save("save_enabled_false", settingsInput({ enabled: false, packageTicketCounts: {} }));
  // App gửi kèm các trường của bản đã đọc (version, updatedAt, updatedByUid): bị bỏ qua.
  save("save_extra_fields", settingsInput({
    version: 99, updatedAt: "2020-01-01T00:00:00.000Z", updatedByUid: "someone", other: { a: 1 },
  }));
  save("save_trimmed_fields", settingsInput({
    programName: "  Boc tham  ", ticketTitle: "\tPhieu\n", message: " Chuc mung ", footerMessage: " Cam on ",
  }));

  // saveLuckyDrawSettings: version mới
  save("save_new_document", settingsInput(), { set: { [LUCKY_PATH]: null } });
  save("save_version_text", settingsInput(), { set: versioned("3") });
  save("save_version_text_bad", settingsInput(), { set: versioned("abc") });
  save("save_version_negative", settingsInput(), { set: versioned(-2) });
  save("save_version_fraction", settingsInput(), { set: versioned(1.5) });
  save("save_version_null", settingsInput(), { set: versioned(null) });
  save("save_version_true", settingsInput(), { set: versioned(true) });
  save("save_version_array", settingsInput(), { set: versioned([5]) });
  save("save_version_object", settingsInput(), { set: versioned({ n: 1 }) });
  save("save_version_zero", settingsInput(), { set: versioned(0) });
  save("save_version_nan", settingsInput(), { set: versioned({ $double: "NaN" }) });
  save("save_version_timestamp", settingsInput(), { set: versioned({ $timestamp: "2026-12-25T10:00:00.250Z" }) });
  save("save_version_missing", settingsInput(), {
    set: { [LUCKY_PATH]: without(lucky(), "version") },
  });
  // Ghi được Infinity, nhưng khung callable không đổi được kết quả sang JSON: app nhận INTERNAL dù đã ghi.
  save("save_version_infinity", settingsInput(), { set: versioned({ $double: "Infinity" }) });
  save("save_overwrites_other_fields", settingsInput(), {
    set: { [LUCKY_PATH]: lucky({ legacyField: "bo", packageTicketCounts: { old: 9 } }) },
  });
  save("save_other_store_document_untouched", settingsInput(), {
    set: { [`pos_lucky_draw_settings/${OTHER_WAREHOUSE}`]: lucky({ warehouseId: OTHER_WAREHOUSE, version: 7 }) },
  });
  return cases;
}

// ---------- Ca luật thuần ----------

function ruleCases() {
  const inputs = [
    undefined, null, [], "x", 5, true, {},
    settingsInput(),
    settingsInput({ paperSize: "POS58" }),
    settingsInput({ paperSize: 80 }),
    settingsInput({ paperSize: "A4", warehouseId: 5 }),
    settingsInput({ warehouseId: 5 }),
    settingsInput({ warehouseId: "" }),
    settingsInput({ warehouseId: " wh-1 " }),
    settingsInput({ warehouseId: text(128) }),
    settingsInput({ warehouseId: text(129) }),
    settingsInput({ warehouseId: `${text(126)} \u00a0` }),
    settingsInput({ programName: "\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u202f\u205f\u3000" }),
    settingsInput({ programName: "\u000b\u000c\u000d\u0085x" }),
    settingsInput({ programName: "\ud83d" }),
    settingsInput({ programName: text(99, true) }),
    settingsInput({ ticketTitle: ["Phieu"] }),
    settingsInput({ message: null }),
    settingsInput({ footerMessage: {} }),
    settingsInput({ enabled: true, packageTicketCounts: {} }),
    settingsInput({ packageTicketCounts: true }),
    settingsInput({ packageTicketCounts: { "": 1 } }),
    settingsInput({ packageTicketCounts: { "\u3000": 1 } }),
    settingsInput({ packageTicketCounts: { "a": 49.999999999999999 } }),
    settingsInput({ packageTicketCounts: { "a": "Infinity" } }),
    settingsInput({ packageTicketCounts: { "a": "  " } }),
    settingsInput({ packageTicketCounts: { "a": [[2]] } }),
    settingsInput({ packageTicketCounts: { "a": [null] } }),
    settingsInput({ packageTicketCounts: { "a": "0b11" } }),
    settingsInput({ packageTicketCounts: { "a": "0o7" } }),
    settingsInput({ packageTicketCounts: { "a": "1_0" } }),
    settingsInput({ packageTicketCounts: { "a": ".5e1" } }),
    settingsInput({ packageTicketCounts: { "a": "+3" } }),
    settingsInput({ packageTicketCounts: { "4294967295": 1, "4294967294": 2, "01": 3, "1": 4 } }),
    settingsInput({ packageTicketCounts: { "z": 51, "a": "" } }),
  ];
  const products = [
    {}, { is_deleted: true }, { is_deleted: "true" }, { is_deleted: false }, { isEnabled: false }, { isEnabled: null },
    { isEnabled: 0 }, { isOpenSales: false }, { isOpenSales: "false" }, { isCategoryEnabled: false },
    { syncStatus: "disabled" }, { syncStatus: "DISABLED" }, { syncStatus: "active" },
    { is_deleted: false, isEnabled: true, isOpenSales: true, isCategoryEnabled: true, syncStatus: "active" },
  ];
  return {
    normalize_lucky_draw_settings: inputs.map((input) => ({
      input: toFixture(input),
      expected: pure(() => luckyDrawPolicy.normalizeLuckyDrawSettings(input)),
    })),
    is_product_available: products.map((input) => ({
      input,
      expected: productAvailability.isProductAvailable(input),
    })),
  };
}

function jposCommit() {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

test("sinh bộ tình huống danh mục bán và cài đặt bốc thăm qua backend JJL", async (t) => {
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
    t.mock.timers.setTime(RealDate.parse(scenario.now));
    const expected = await invoke(clone(scenario.data ?? null), scenario.uid);
    const writes = changes(before, await dump());
    calls.push({ ...clone(scenario), expected, writes });
  }
  t.mock.timers.setTime(NOW);
  const rules = ruleCases();
  const byName = Object.fromEntries(calls.map((call) => [call.name, call]));

  // Vài điểm chắc chắn, để biết bộ sinh chạy đúng đường.
  const ids = (name) => byName[name].expected.result.products.map((product) => product.goodsId);
  assert.equal(byName.products_base.expected.result.fetchedAt, iso(NOW));
  assert.deepEqual(ids("products_catalog_edges").slice(0, 4), ["10", "9", "A-upper", "a-lower"]);
  for (const id of ["e-price-infinite-after", "e-price-missing-after", "e-price-text-after"]) {
    assert.ok(!ids("products_catalog_edges").includes(id), id);
  }
  assert.ok(!ids("products_base").includes("p-souvenir-free"));
  assert.ok(ids("products_vietnam").includes("p-souvenir-free"));
  assert.ok(ids("products_vietnam").includes("p-local-only"));
  assert.ok(!ids("products_vietnam").includes("p-member-blocked"));
  assert.ok(!ids("products_vietnam").includes("p-ticket-blocked"));
  assert.ok(ids("products_vietnam_midnight").includes("p-ticket-late"));
  assert.deepEqual(byName.products_empty.expected.result.products, []);
  assert.equal(byName.products_payload_other_store.expected.error.status, "PERMISSION_DENIED");
  assert.equal(byName.products_user_without_profile.expected.result.products.length > 0, true);
  assert.deepEqual(byName.read_missing.expected.result, { settings: null });
  assert.equal(byName.read_payload_missing.expected.error.message, "Điểm bán không hợp lệ.");
  assert.equal(byName.read_user_missing.expected.error.message, "Không thể xử lý cấu hình phiếu bốc thăm.");
  assert.equal(byName.read_no_login.expected.error.status, "PERMISSION_DENIED");
  assert.equal(byName.save_manager.expected.result.settings.version, 2);
  assert.ok(byName.save_manager.writes[LUCKY_PATH]);
  assert.equal(byName.save_cashier.expected.error.message, "Bạn không có quyền thay đổi cấu hình phiếu bốc thăm.");
  assert.deepEqual(Object.keys(byName.save_cashier.writes), []);
  assert.equal(byName.save_counts_numeric_key_first.expected.error.message, "Số phiếu của mỗi gói phải từ 0 đến 50.");
  assert.deepEqual(byName.save_counts_duplicates.expected.result.settings.packageTicketCounts, { "5": 3, "p-a": 2 });
  assert.equal(byName.save_version_infinity.expected.error.status, "INTERNAL");
  assert.ok(byName.save_version_infinity.writes[LUCKY_PATH]);

  const output = {
    source: {
      jpos_commit: jposCommit(),
      generator: "functions/test/posCatalogScenarios.emulator.js",
      generated_at: iso(NOW),
      tz: process.env.TZ,
    },
    bases: BASES,
    rules,
    calls,
  };
  if (process.env.POS_CATALOG_SCENARIOS_OUT) {
    fs.writeFileSync(process.env.POS_CATALOG_SCENARIOS_OUT, `${JSON.stringify(output, null, 1)}\n`, "utf8");
  }
});
