/* eslint-disable @typescript-eslint/no-require-imports */
// JJL bước C, đợt 3, phần B (P8): sinh bộ tình huống thanh toán QR qua backend để backend JJL phát lại
// (jjl-data-sync, api/tests/fixtures/pos_payos_scenarios.json). 13 thao tác của payosPayment: create, status, timeout,
// resume, recreate, cancel, watch, manual-confirm, reconcile-check, reconcile-ack, reconcile-closeout,
// get-fallback-settings, save-fallback-settings. Không có reconcile-list: thao tác này ở lại Cloud Functions vì project
// test thiếu chỉ mục của nó.
//
// Chạy chính code JPOS đã build (lib/) trên Firestore emulator, không bao giờ trên project thật:
// - PayOS: client thật của getPayOS() (thư viện @payos/node, khóa giả), thay `fetch` bằng bản giả trả lần lượt các phản
//   hồi soạn sẵn của tình huống (kết quả có chữ ký, lỗi HTTP, mất kết nối, hết giờ). Không có gì ra mạng.
// - Lệnh ghi song song: đặt SHADOW_BACKEND_URL tới một địa chỉ `.invalid` rồi bắt ở `fetch`, nên ghi lại đúng lệnh JPOS
//   gửi (đường dẫn, thân JSON).
// - Giờ đóng băng trong một lần gọi, chỉ chạy khi chờ: hàm chờ giữa các lần thử của thư viện PayOS và lần chờ 250 ms của
//   khóa kiểm PayOS (payosCheckLease.ts) làm đồng hồ tiến đúng số mili giây chờ, rồi chạy tiếp ngay. Hết giờ của PayOS xảy
//   ra ngay, đồng hồ không chạy.
// - Nguồn ngẫu nhiên thay bằng giá trị băm từ tên tình huống, ghi lại theo thứ tự dùng, theo từng chỗ dùng: mã PayOS
//   (randomInt), mã khóa kiểm PayOS, mã nhật ký trả voucher (randomUUID), mã theo dõi (randomBytes), mã vé, mã yêu cầu
//   hóa đơn. `Math.random` (độ nhiễu khi thử lại) cố định 0,4.
//
// Mỗi tình huống: Firestore trước (một nền cộng phần sửa), giờ, đầu vào, các phản hồi của PayOS. Ghi lại: kết quả hay lỗi
// như khung callable trả; tài liệu bị ghi; từng yêu cầu gửi PayOS (URL, header, thân, thời gian chờ) và phản hồi; các lần
// chờ; lệnh ghi song song; giá trị ngẫu nhiên đã dùng. Các nền sau nền đầu là trạng thái thật do các lần gọi `setup_*`
// để lại (tạo mã, mở theo dõi, xác nhận tay…). Kèm các bảng luật thuần.
//
//   npm run build && TZ=UTC FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 GCLOUD_PROJECT=demo-jjl-pos-payos \
//     POS_PAYOS_SCENARIOS_OUT=<file> node --test test/posPayosScenarios.emulator.js
//
// POS_PAYOS_SCENARIOS_DEBUG=<file> (không bắt buộc) ghi thêm bản tóm tắt mỗi tình huống, để soát nhanh khi sửa bộ sinh.
//
// Dữ liệu đều là dữ liệu giả (email đuôi example.invalid, khóa PayOS giả).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const nodeCrypto = require("node:crypto");
const { execSync } = require("node:child_process");

const PROJECT = "demo-jjl-pos-payos";
if (process.env.GCLOUD_PROJECT !== PROJECT || process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:8085") {
  throw new Error(`Chỉ chạy trên emulator 127.0.0.1:8085 với GCLOUD_PROJECT=${PROJECT}.`);
}
if (process.env.TZ !== "UTC") {
  throw new Error("Chạy với TZ=UTC: Cloud Functions chạy giờ UTC.");
}
const OWN_VARIABLES = [
  "SHADOW_BACKEND_URL", "SHADOW_DELIVERY", "SHADOW_STORE_TOKENS", "PAYOS_CLIENT_ID", "PAYOS_API_KEY",
  "PAYOS_CHECKSUM_KEY", "PAYOS_BASE_URL", "PAYOS_PARTNER_CODE", "PAYOS_LOG",
];
for (const name of OWN_VARIABLES) {
  if (process.env[name] !== undefined) {
    throw new Error(`Bỏ biến ${name}: bộ sinh tự đặt khóa giả, không gọi PayOS hay backend thật.`);
  }
}

const WAREHOUSE = "wh-store-1";
const OTHER_WAREHOUSE = "wh-store-2";
const MAIN_WAREHOUSE = "wh-main";
// Khóa PayOS giả, như bộ sinh client PayOS (payosClientScenarios.js). Địa chỉ ghi song song không bao giờ phân giải được.
const CREDENTIALS = { clientId: "jjl-client-id-gia", apiKey: "jjl-api-key-gia", checksumKey: "jjl-checksum-key-gia" };
const SHADOW_URL = "http://shadow.jjl.invalid";
const SHADOW_PREFIX = `${SHADOW_URL}/shadow/pos-orders/`;
process.env.PAYOS_CLIENT_ID = CREDENTIALS.clientId;
process.env.PAYOS_API_KEY = CREDENTIALS.apiKey;
process.env.PAYOS_CHECKSUM_KEY = CREDENTIALS.checksumKey;
process.env.SHADOW_BACKEND_URL = SHADOW_URL;
process.env.SHADOW_STORE_TOKENS = JSON.stringify({
  [WAREHOUSE]: "store-token-1", [OTHER_WAREHOUSE]: "store-token-2", [MAIN_WAREHOUSE]: "store-token-main",
});

const RealDate = Date;
const { Timestamp } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
// Hàm encode của khung callable (đổi undefined thành null). firebase-functions không xuất nó trong "exports", nên nạp
// theo đường dẫn file.
const { encode } = require(path.resolve(__dirname, "../node_modules/firebase-functions/lib/common/providers/https.js"));
const { createCryptoProvider } = require("@payos/node/lib/crypto");
const { db } = require("../lib/config/firebase");
const { payosPayment } = require("../lib/payment/payosCallable");
const payosService = require("../lib/services/payosService");
const invoiceToken = require("../lib/order/invoiceRequestToken");
const payosPolicy = require("../lib/payment/payosPolicy");
const fixedTransferPolicy = require("../lib/payment/fixedTransferPolicy");
const checkLease = require("../lib/payment/payosCheckLease");
const reconciliationPolicy = require("../lib/payment/payosReconciliationPolicy");
const reportAccess = require("../lib/order/reportAccessPolicy");
const orderLifecycle = require("../lib/order/orderLifecycle");
const orderFunctions = require("../lib/order/functions");

const EMULATOR_DOCUMENTS =
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`;
const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;

// 10:00 ngày 10/12/2026 giờ Việt Nam.
const NOW = RealDate.UTC(2026, 11, 10, 3, 0, 0, 0);
const iso = (ms) => new RealDate(ms).toISOString();
const sha256 = (value) => nodeCrypto.createHash("sha256").update(value).digest("hex");
const clone = (value) => JSON.parse(JSON.stringify(value));

// ---------- Ghi lại một lần gọi ----------

const record = { active: false, seed: "", steps: [], payos: [], sleeps: [], shadow: [], random: {}, problems: [] };
let timers = null;

function advance(ms) {
  timers.setTime(Date.now() + ms);
}

/** Giá trị ngẫu nhiên cố định thứ n của một chỗ dùng (`tag`), băm từ tên tình huống; ghi lại theo thứ tự dùng. */
function take(tag, make) {
  const list = (record.random[tag] ??= []);
  const value = make(sha256(`${tag}:${record.seed}:${list.length + 1}`));
  list.push(value);
  return value;
}

// Khung gọi trực tiếp hàm bị thay: dòng 0 là "Error", 1 là callerFrame, 2 là hàm thay thế, 3 là nơi gọi. Chỉ xét khung
// này, không xét cả ngăn xếp: ngăn xếp có cả các khung async, nên thư viện Firestore (randomBytes(40) cho mã request) gọi
// bên trong code JPOS cũng sẽ khớp.
const callerFrame = () => (new Error().stack ?? "").split("\n")[3] ?? "";

function uuidOf(hex) {
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const real = {
  randomUUID: nodeCrypto.randomUUID,
  randomInt: nodeCrypto.randomInt,
  randomBytes: nodeCrypto.randomBytes,
  webRandomUUID: globalThis.crypto.randomUUID.bind(globalThis.crypto),
  setTimeout: globalThis.setTimeout,
  fetch: globalThis.fetch,
  random: Math.random,
};

// Code JPOS gọi `(0, node_crypto_1.randomUUID)()`: tra thuộc tính lúc gọi, nên thay được trên module. Chỉ thay lời gọi từ
// code JPOS (xét khung gọi trực tiếp), thư viện khác vẫn dùng bản thật.
nodeCrypto.randomUUID = function randomUUID(...args) {
  if (record.active) {
    const stack = callerFrame();
    if (/payosCheckLease\.js:/.test(stack)) return take("lease", uuidOf);
    if (/voucherRedemptionService\.js:/.test(stack)) return take("audit", uuidOf);
  }
  return real.randomUUID(...args);
};
// Lỗi ném ra ở đây sẽ bị code JPOS bắt (thành "INTERNAL"), nên chỉ ghi vào danh sách lỗi của bộ sinh.
nodeCrypto.randomInt = function randomInt(...args) {
  if (record.active && /payosFunctions\.js:/.test(callerFrame())) {
    const [min, max] = args;
    if (min === 0 && max === 100) return take("orderCode", (hex) => parseInt(hex.slice(0, 12), 16) % 100);
    record.problems.push(`randomInt(${args.join(", ")}) lạ từ payosFunctions.js`);
  }
  return real.randomInt(...args);
};
nodeCrypto.randomBytes = function randomBytes(size, ...rest) {
  if (record.active && /paymentStatusProjection\.js:/.test(callerFrame())) {
    if (size === 32 && rest.length === 0) return Buffer.from(take("watch", (hex) => hex), "hex");
    record.problems.push(`randomBytes(${size}) lạ từ paymentStatusProjection.js`);
  }
  return real.randomBytes(size, ...rest);
};
// Mã vé: `JT-` + crypto.randomUUID (biến toàn cục) trong order/functions.ts.
globalThis.crypto.randomUUID = function randomUUID() {
  if (record.active && /[\\/]order[\\/]functions\.js:/.test(callerFrame())) return take("ticket", uuidOf);
  return real.webRandomUUID();
};
invoiceToken.createInvoiceRequestToken = () =>
  take("invoiceToken", (hex) => Buffer.from(hex, "hex").toString("base64url"));

// Thời gian chờ đặt cho mỗi lần gửi (AbortSignal.timeout): ghi lại; tín hiệu chỉ hủy khi tình huống cho hết giờ.
const signalTimeouts = new WeakMap();
AbortSignal.timeout = function timeout(ms) {
  const controller = new AbortController();
  signalTimeouts.set(controller.signal, { ms, controller });
  return controller.signal;
};

// Lần chờ 250 ms của khóa kiểm PayOS: đồng hồ tiến 250 ms rồi chạy tiếp ngay.
globalThis.setTimeout = function setTimeout(callback, ms, ...args) {
  if (record.active && ms === 250 && /payosCheckLease\.js:/.test(callerFrame())) {
    record.sleeps.push({ from: "lease", ms });
    advance(ms);
    return real.setTimeout(callback, 0, ...args);
  }
  return real.setTimeout(callback, ms, ...args);
};

// Lệnh ghi song song (shadowBackend.ts, deliver): bắt thân lệnh, trả như backend đã nhận.
globalThis.fetch = async function fetch(input, init) {
  const url = String(input);
  if (url.startsWith(SHADOW_URL)) {
    if (!record.active || !url.startsWith(SHADOW_PREFIX)) throw new Error(`Lệnh ghi song song lạ: ${url}`);
    assert.equal(init.method, "POST");
    record.shadow.push({ path: url.slice(SHADOW_PREFIX.length), command: JSON.parse(init.body) });
    return new Response(JSON.stringify({ result: "applied", reason: null }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return real.fetch(input, init);
};

// PayOS giả: phản hồi lần lượt của tình huống. Mỗi phản hồi là một giá trị, hoặc một hàm nhận yêu cầu (để trả đúng mã
// PayOS JPOS vừa sinh).
async function payosFetch(input, init) {
  const timeout = signalTimeouts.get(init.signal);
  const request = {
    method: init.method,
    url: String(input),
    headers: { ...init.headers },
    body: init.body ?? null,
    timeout: timeout ? timeout.ms : null,
  };
  const step = record.steps.shift();
  if (!step) {
    record.problems.push(`PayOS bị gọi quá số phản hồi đã soạn: ${request.method} ${request.url}`);
    throw new Error("bo-sinh: het phan hoi PayOS");
  }
  const reply = typeof step === "function" ? await step(request) : step;
  record.payos.push({ ...request, reply });
  if (reply.kind === "network") throw new TypeError("fetch failed");
  if (reply.kind === "timeout") {
    timeout.controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    throw init.signal.reason;
  }
  return new Response(reply.body, { status: reply.status, headers: reply.headers });
}

const payos = payosService.getPayOS();
assert.equal(payos.baseURL, "https://api-merchant.payos.vn");
assert.equal(payos.timeout, 30_000);
assert.equal(payos.maxRetries, 2);
payos.fetch = payosFetch;
payos.sleep = async (ms) => {
  record.sleeps.push({ from: "payos", ms });
  advance(ms);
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

// Trường mang undefined được bỏ như JSON; undefined đứng riêng (giá trị trả về, phần tử mảng) ghi là {"$undefined": true}.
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
  const response = await real.fetch(EMULATOR_DOCUMENTS, { method: "DELETE" });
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

async function invoke(data, uid) {
  const request = { data, auth: uid ? { uid, token: { uid } } : undefined, rawRequest: {}, acceptsStreaming: false };
  try {
    return { result: encode(await payosPayment.run(request)) };
  } catch (error) {
    return errorOutcome(error);
  }
}

// ---------- PayOS giả ----------

const signer = createCryptoProvider();
const reply = (status, body, headers = {}) => ({
  kind: "response",
  status,
  headers: { "content-type": "application/json", ...headers },
  body,
});
const NETWORK = { kind: "network" };
const TIMEOUT = { kind: "timeout" };

/** Thân kết quả thành công; chữ ký mặc định là chữ ký đúng tính bằng chính thư viện. */
async function signedBody(data, { code = "00", desc = "success", signature } = {}) {
  const value = signature === undefined ? await signer.createSignatureFromObj(data, CREDENTIALS.checksumKey) : signature;
  return JSON.stringify({ code, desc, data, signature: value });
}

const linkIdOf = (orderCode) => `plink-${orderCode}`;

/** Mã PayOS trong đường dẫn `/v2/payment-requests/{mã PayOS hoặc paymentLinkId}[/cancel]`. */
function orderCodeOf(request) {
  const id = decodeURIComponent(new URL(request.url).pathname.split("/")[3]);
  return Number(id.startsWith("plink-") ? id.slice("plink-".length) : id);
}

/** Tạo mã thành công: trả đúng mã PayOS, số tiền, nội dung, hạn mà JPOS gửi. */
function created(overrides = {}, options = {}) {
  return async (request) => {
    const body = JSON.parse(request.body);
    const data = {
      bin: "970422",
      accountNumber: "0000000000",
      accountName: "PAYOS GIA LAP",
      amount: body.amount,
      description: body.description,
      orderCode: body.orderCode,
      currency: "VND",
      paymentLinkId: linkIdOf(body.orderCode),
      status: "PENDING",
      expiredAt: body.expiredAt,
      checkoutUrl: `https://pay.payos.vn/web/${linkIdOf(body.orderCode)}`,
      qrCode: `qr-gia-${body.orderCode}-${body.amount}`,
      ...overrides,
    };
    return reply(200, await signedBody(data, options));
  };
}

/** Thông tin một mã (hỏi trạng thái, kết quả hủy). `amount` là số tiền của mã. */
function info(status, { amount = 15000, amountPaid, reason = null, ...extra } = {}, options = {}) {
  return async (request) => {
    const orderCode = orderCodeOf(request);
    const paid = amountPaid ?? (status === "PAID" ? amount : 0);
    const data = {
      id: linkIdOf(orderCode),
      orderCode,
      amount,
      amountPaid: paid,
      amountRemaining: amount - paid,
      status,
      createdAt: "2026-12-10T10:00:00+07:00",
      transactions: paid > 0
        ? [{
            reference: `FT26344${String(orderCode).slice(-6)}`,
            amount: paid,
            accountNumber: "0000000000",
            description: "THANH TOAN QR GIA",
            transactionDateTime: "2026-12-10T10:00:40+07:00",
            virtualAccountName: null,
            virtualAccountNumber: null,
            counterAccountBankId: "970422",
            counterAccountBankName: null,
            counterAccountName: "NGUOI MUA GIA",
            counterAccountNumber: "0000000001",
          }]
        : [],
      canceledAt: status === "CANCELLED" ? "2026-12-10T10:01:00+07:00" : null,
      cancellationReason: status === "CANCELLED" ? reason : null,
      ...extra,
    };
    return reply(200, await signedBody(data, options));
  };
}

/** Kết quả hủy: mã đã hủy, kèm đúng lý do JPOS gửi. */
function cancelled(extra = {}) {
  return async (request) => {
    const reason = request.body ? JSON.parse(request.body).cancellationReason ?? null : null;
    return info("CANCELLED", { reason, ...extra })(request);
  };
}

const failure = (status, code, desc, headers = {}) => reply(status, JSON.stringify({ code, desc, data: null }), headers);
const SERVER_ERROR = failure(500, "99", "Lỗi hệ thống PayOS");
const NOT_FOUND = failure(404, "101", "Không tìm thấy thông tin đơn thanh toán");
const BAD_REQUEST = failure(400, "20", "Thông tin truyền lên không đúng");

// ---------- Dữ liệu mẫu ----------

const SHOP = 101;
const DEVICE = "device-1";
const DEVICE_2 = "device-2";
const DEVICE_OTHER = "device-3";
const credentialOf = (deviceId) => `credential-of-${deviceId}`;
const deviceAuth = (deviceId = DEVICE) => ({ device_id: deviceId, device_credential: credentialOf(deviceId) });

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

function device(deviceId, overrides = {}) {
  return {
    name: `Quay ${deviceId}`,
    status: "ACTIVE",
    is_deleted: false,
    warehouse_id: WAREHOUSE,
    credential_hash: sha256(credentialOf(deviceId)),
    payment_latency_optimization_enabled: true,
    ...overrides,
  };
}

// 49 đơn vị UTF-16, nên `goodsName.slice(0, 50)` cắt giữa cặp thay thế của biểu tượng ngay sau.
const LONG_NAME_HEAD = "Vé combo gia đình cuối tuần kèm nước và bắp rang ";
if (LONG_NAME_HEAD.length !== 49) throw new Error(`LONG_NAME_HEAD dài ${LONG_NAME_HEAD.length}, cần 49.`);
const FOOD_NAME = "Nước suối \"Lavie\" 500ml";

const PRODUCTS = {
  "p-food": {
    goodsName: FOOD_NAME, price: 15000, afterTaxPrice: 0, taxRate: 10, taxRateType: 1, category: 3,
    typeName: "Do uong", isEnabled: true, isOpenSales: true, is_deleted: false,
  },
  "p-ticket": {
    goodsName: "Vé vào cổng", price: 100000, afterTaxPrice: 108000, taxRate: 8, taxRateType: 1, category: 4,
    ticketsPerUnit: 2, typeId: "T-VE",
  },
  "p-toy": { goodsName: "Gấu bông", price: 50000, afterTaxPrice: 54000, taxRate: 8, taxRateType: 1, category: 2 },
  "p-long": { goodsName: `${LONG_NAME_HEAD}🍿 cỡ lớn`, price: 99000, afterTaxPrice: 0, taxRate: 8, taxRateType: 1, category: 3 },
  "p-zero": { goodsName: "Quà tặng", price: 0, category: 3 },
  "p-card": { goodsName: "Gói thành viên", price: 500000, afterTaxPrice: 500000, category: 1 },
  "p-hidden": { goodsName: "Hàng ẩn", price: 10000, category: 3 },
};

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

function voucherSetting(campaignId, overrides = {}) {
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

function voucherCode(campaignId, overrides = {}) {
  return { campaign_id: campaignId, reward_type: "FREE_ITEM", status: "AVAILABLE", is_deleted: false, revision: 1, ...overrides };
}

const voucherSettingPath = (warehouseId, campaignId) => `pos_voucher_campaign_settings/${warehouseId}__${campaignId}`;
const settingsPath = (id) => `pos_payment_settings/${id}`;

function paymentSettings(deviceId, overrides = {}) {
  return {
    deviceId,
    warehouseId: WAREHOUSE,
    enabled: true,
    fixedTransferOnly: false,
    bankBin: "970422",
    accountNumber: "0123456789",
    accountName: "CONG TY JOY WORLD & CO+1",
    version: 2,
    updatedAt: "2026-12-01T03:00:00.000Z",
    updatedByUid: "user-2",
    ...overrides,
  };
}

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
      workplace_facility_id: OTHER_WAREHOUSE,
    }),
    "roles/cashier": {
      is_deleted: false,
      permissions: {
        "pos.login": true, "pos.sales.create": true, "pos.orders.read_own_today": true, "pos.shift.read_own_today": true,
      },
    },
    "roles/lead": {
      is_deleted: false,
      permissions: {
        "pos.login": true, "pos.sales.create": true, "pos.orders.read": true, "pos.payments.manual_confirm": true,
        "pos.settings.manage": true, "pos.shift.close": true, "pos.shift.print": true,
      },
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
    [`pos_devices/${DEVICE}`]: device(DEVICE),
    [`pos_devices/${DEVICE_2}`]: device(DEVICE_2, { payment_latency_optimization_enabled: false }),
    [`pos_devices/${DEVICE_OTHER}`]: device(DEVICE_OTHER, { warehouse_id: OTHER_WAREHOUSE }),
    ...Object.fromEntries(Object.entries(PRODUCTS).map(([id, data]) => [`jpos_products/${id}`, data])),
    [`pos_product_visibility_settings/${WAREHOUSE}`]: { disabled_product_ids: ["p-hidden"], disabled_group_keys: [] },
    [`pos_lucky_draw_settings/${WAREHOUSE}`]: {
      warehouseId: WAREHOUSE, enabled: true, paperSize: "POS80", programName: "Boc tham", ticketTitle: "Phieu",
      message: "Chuc mung", footerMessage: "Cam on", packageTicketCounts: { "p-toy": 2, "p-card": 5 }, version: 1,
    },
    [`pos_vietnam_product_settings/${WAREHOUSE}`]: { enabled: false, member_packages_enabled: false },
    "marketing_voucher_campaigns/camp-free": campaign(),
    "marketing_voucher_campaigns/camp-pct": campaign({
      name: "Giam 10 phan tram", reward_value: 10, prefix: "PCT", suffix: "",
      code_counts: { available: 10, distributed: 2, used: 0 }, revision: 2,
    }),
    [voucherSettingPath(WAREHOUSE, "camp-free")]: voucherSetting("camp-free"),
    [voucherSettingPath(WAREHOUSE, "camp-pct")]: voucherSetting("camp-pct", { product_id: "p-ticket" }),
    "marketing_voucher_codes/FREE0001X": voucherCode("camp-free", { campaign_name: "Tang nuoc" }),
    "marketing_voucher_codes/FREE0002X": voucherCode("camp-free", { status: "DISTRIBUTED", revision: 3 }),
    "marketing_voucher_codes/PCT0001": voucherCode("camp-pct", {
      reward_type: "DISCOUNT_PERCENT", reward_value: 10, status: "DISTRIBUTED", revision: 2,
    }),
    [settingsPath(DEVICE)]: paymentSettings(DEVICE),
  };
}

const BASES = { base: baseState() };

/** Thêm vai trò ở cửa hàng thứ hai: từ 2.0.15 đơn vẫn phải thuộc cửa hàng của máy POS đang gọi. */
const atBothStores = (userId, roleId) => ({
  "user_warehouse_roles/assign-5": assignment({ user_id: userId, role_id: roleId, warehouse_id: OTHER_WAREHOUSE }),
});

// Đơn. Mã đơn mới tạo trong các tình huống, và đơn soạn tay (lập lúc 09:50 giờ Việt Nam).
const ORDER_FOOD = "ORD-1796871300000-QRF001";
const ORDER_VOUCHER = "ORD-1796871300000-QRV001";
const ORDER_LEAD = "ORD-1796871300000-QRL001";
const ORDER_FIXED = "ORD-1796871300000-FIX001";
const ORDER_FIXED_LEAD = "ORD-1796871300000-FIX002";
const ORDER_NEW = "ORD-1796871500000-NEW001";
const ORDER_CASH = "ORD-1796871000000-CSH001";
const ORDER_PACKAGE = "ORD-1796871000000-PKG001";
const CREATED_EARLIER = iso(NOW - 10 * MINUTE_MS);
const TOKEN = `${"Aa0_".repeat(10)}Bb-`;
const orderPath = (id) => `pos_orders/${id}`;
const checkPath = (orderCode) => `pos_payment_checks/${orderCode}`;

function cashDraft(id = ORDER_CASH, overrides = {}) {
  return {
    localOrderId: id,
    hkOrderNumber: null,
    hkCreateAttempted: false,
    invoiceRequestToken: TOKEN,
    invoiceRequestCreatedAt: CREATED_EARLIER,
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
      goodsId: "p-food", goodsName: FOOD_NAME, price: 15000, quantity: 1, unitPriceBeforeTax: 13636, taxRate: 10,
      taxAmount: 1364, ticketsPerUnit: 0, luckyDrawTicketsPerUnit: 0,
    }],
    sync: { retryCount: 0, lastError: null, syncedAt: null },
    createdAt: CREATED_EARLIER,
    updatedAt: CREATED_EARLIER,
    ...overrides,
  };
}

const paidCash = (id, overrides = {}) => cashDraft(id, {
  status: "LOCAL_PAID", paymentStatus: "PAID", syncStatus: "PENDING", paidAt: CREATED_EARLIER, updatedAt: CREATED_EARLIER,
  ...overrides,
});

function packageDraft(overrides = {}) {
  return cashDraft(ORDER_PACKAGE, {
    orderKind: "MEMBER_PACKAGE",
    uid: "member-1",
    member: { uid: "member-1", memberCode: "M001", fullName: "Nguoi Mua Gia", phone: "0900000000", levelName: "Gold" },
    subtotalAmount: 500000,
    totalAmount: 500000,
    items: [{
      goodsId: "p-card", goodsName: "Gói thành viên", price: 500000, quantity: 1, ticketsPerUnit: 0,
      luckyDrawTicketsPerUnit: 5,
    }],
    ...overrides,
  });
}

// Đơn cho kết ca: trả trong ngày, của người khác, cửa hàng khác, đã hoàn tiền, trả hôm qua.
const CLOSEOUT_ORDERS = {
  [orderPath("ORD-1796868000000-CLS001")]: paidCash("ORD-1796868000000-CLS001", {
    paidAt: iso(NOW - HOUR_MS), createdAt: iso(NOW - HOUR_MS - MINUTE_MS), updatedAt: iso(NOW - HOUR_MS),
  }),
  [orderPath("ORD-1796868000000-CLS002")]: paidCash("ORD-1796868000000-CLS002", {
    createdBy: "user-2", operatorName: "Truong Ca", status: "SYNC_SUCCESS", syncStatus: "SYNC_SUCCESS",
    paymentMethod: "QR_CODE", paymentMethodId: "QR_CODE", paymentMethodName: "Chuyển khoản",
    totalAmount: 30000, subtotalAmount: 30000, paidAt: iso(NOW - 50 * MINUTE_MS), createdAt: iso(NOW - 52 * MINUTE_MS),
    updatedAt: iso(NOW - 50 * MINUTE_MS),
  }),
  [orderPath("ORD-1796868000000-CLS003")]: paidCash("ORD-1796868000000-CLS003", {
    warehouseId: OTHER_WAREHOUSE, paidAt: iso(NOW - 40 * MINUTE_MS), createdAt: iso(NOW - 41 * MINUTE_MS),
  }),
  [orderPath("ORD-1796868000000-CLS004")]: paidCash("ORD-1796868000000-CLS004", {
    status: "CANCELLED", paymentStatus: "REFUNDED", syncStatus: "CANCELLED", cancelledAt: iso(NOW - 30 * MINUTE_MS),
    cancelledBy: "user-2", refundedAt: iso(NOW - 30 * MINUTE_MS), refundedAmount: 15000,
    paidAt: iso(NOW - 2 * HOUR_MS), createdAt: iso(NOW - 2 * HOUR_MS - MINUTE_MS), updatedAt: iso(NOW - 30 * MINUTE_MS),
  }),
  [orderPath("ORD-1796781600000-CLS005")]: paidCash("ORD-1796781600000-CLS005", {
    paidAt: iso(NOW - 25 * HOUR_MS), createdAt: iso(NOW - 25 * HOUR_MS), updatedAt: iso(NOW - 25 * HOUR_MS),
  }),
};

// Giờ của các bước: tạo mã lúc NOW; mã hiện 5 phút, sống 15 phút.
const T_WATCH = NOW + 5 * SECOND_MS;
const T_SOON = NOW + MINUTE_MS;
const T_DISPLAY_OVER = NOW + 6 * MINUTE_MS;
const T_LINK_OVER = NOW + 16 * MINUTE_MS;
// Xác nhận tay lúc T_SOON, hạn đối soát 5 phút sau đó.
const T_DUE_PASSED = NOW + 7 * MINUTE_MS;
const TODAY = { startAt: "2026-12-09T17:00:00.000Z", endAt: "2026-12-10T17:00:00.000Z" };

// ---------- Tình huống gọi hàm ----------

const line = (goodsId, quantity, quotedPrice) => ({ goodsId, quantity, ...(quotedPrice === undefined ? {} : { quotedPrice }) });
const qrCart = (localOrderId, items, quotedTotalAmount, overrides = {}) => ({
  localOrderId, shopId: SHOP, warehouseId: WAREHOUSE, items, voucherCodes: [], quotedTotalAmount, ...overrides,
});
const foodCart = (localOrderId = ORDER_NEW, overrides = {}) => qrCart(localOrderId, [line("p-food", 1, 15000)], 15000, overrides);
const closeout = (overrides = {}) => ({ warehouseId: WAREHOUSE, ...TODAY, scope: "ALL_USERS", purpose: "VIEW", ...overrides });
const order = (localOrderId) => ({ localOrderId });

function call(name, action, payload, options = {}) {
  return {
    name,
    base: options.base ?? "base",
    set: options.set ?? {},
    now: iso(options.now ?? NOW),
    uid: options.uid === undefined ? "user-1" : options.uid,
    data: options.data ?? {
      device_auth: deviceAuth(options.device),
      ...(action === undefined ? {} : { action }),
      ...(payload === undefined ? {} : { payload }),
    },
    payos: options.payos ?? [],
  };
}

function docOf(baseName, documentPath) {
  const document = BASES[baseName][documentPath];
  if (!document) throw new Error(`Nền ${baseName} không có ${documentPath}`);
  return clone(document);
}

const currentAttempt = (doc) => doc.paymentDetails.attempts.find(
  (attempt) => attempt.orderCode === doc.paymentDetails.currentOrderCode,
);

/** Phần sửa: đơn của nền `baseName`, sửa bằng `mutate`. */
function patched(baseName, id, mutate) {
  const doc = docOf(baseName, orderPath(id));
  mutate(doc);
  return { [orderPath(id)]: doc };
}

const codeOf = (baseName, id) => docOf(baseName, orderPath(id)).paymentDetails.currentOrderCode;

/** Khóa kiểm PayOS của mã hiện tại của đơn, như do nơi khác (máy khác, webhook) để lại. */
function lease(baseName, id, values) {
  return { [checkPath(codeOf(baseName, id))]: values };
}

function baseCalls() {
  const cases = [];
  const add = (...args) => cases.push(call(...args));
  const cash = { [orderPath(ORDER_CASH)]: cashDraft() };

  // Khung callable: máy, token, kho trong payload, thao tác.
  add("frame_no_auth", "status", order(ORDER_CASH), { uid: null, set: cash });
  add("frame_bad_device_secret", "status", order(ORDER_CASH), {
    set: cash, data: { device_auth: { device_id: DEVICE, device_credential: "sai" }, action: "status", payload: order(ORDER_CASH) },
  });
  add("frame_payload_other_warehouse", "status", { ...order(ORDER_CASH), warehouseId: OTHER_WAREHOUSE }, { set: cash });
  add("frame_payload_warehouse_padded", "get-fallback-settings", { warehouseId: ` ${WAREHOUSE} ` });
  add("frame_unknown_action", "bogus", order(ORDER_CASH), { set: cash });
  add("frame_missing_action", undefined, order(ORDER_CASH), { set: cash });
  add("frame_prototype_action", "constructor", order(ORDER_CASH), { set: cash });
  add("frame_watch_without_payload", "watch", undefined);
  add("frame_create_null_payload", "create", null);
  add("frame_runtime_flag_off", "get-fallback-settings", { warehouseId: WAREHOUSE }, { device: DEVICE_2 });
  add("frame_device_other_store", "get-fallback-settings", { warehouseId: OTHER_WAREHOUSE }, {
    device: DEVICE_OTHER, uid: "user-4",
  });

  // watch: mở phiên theo dõi trên đơn soạn tay.
  add("watch_new", "watch", order(ORDER_CASH), { set: cash });
  add("watch_existing_id", "watch", order(ORDER_CASH), {
    set: { [orderPath(ORDER_CASH)]: cashDraft(ORDER_CASH, { paymentWatchId: sha256("watch-existing") }) },
  });
  add("watch_bad_id", "watch", { localOrderId: "ORD-1-ABC" });
  add("watch_missing_order", "watch", order(ORDER_NEW));
  add("watch_other_user", "watch", order(ORDER_CASH), {
    set: { [orderPath(ORDER_CASH)]: cashDraft(ORDER_CASH, { createdBy: "user-2" }) },
  });
  add("watch_other_device", "watch", order(ORDER_CASH), { set: cash, device: DEVICE_2 });
  add("watch_order_without_device", "watch", order(ORDER_CASH), {
    set: { [orderPath(ORDER_CASH)]: (() => { const doc = cashDraft(); delete doc.deviceId; return doc; })() },
  });
  add("watch_order_other_warehouse", "watch", order(ORDER_CASH), {
    set: { [orderPath(ORDER_CASH)]: cashDraft(ORDER_CASH, { warehouseId: OTHER_WAREHOUSE }) },
  });
  add("watch_session_without_store", "watch", order(ORDER_CASH), { set: cash, uid: "user-4" });
  add("watch_paid_order", "watch", order(ORDER_CASH), {
    set: { [orderPath(ORDER_CASH)]: paidCash(ORDER_CASH) },
  });

  // create: đơn mới.
  add("create_new_long_name", "create", qrCart(ORDER_NEW, [line("p-long", 2, 99000)], 198000), { payos: [created()] });
  add("create_new_ticket_lucky", "create",
    qrCart(ORDER_NEW, [line("p-ticket", 1, 108000), line("p-toy", 1, 54000)], 162000), { payos: [created()] });
  add("create_new_member", "create", foodCart(ORDER_NEW, {
    uid: "member-1",
    member: { uid: "member-1", memberCode: "M001", fullName: "Nguoi Mua Gia", phone: "0900000000", levelName: "Gold" },
  }), { payos: [created()] });
  add("create_new_device_overridden", "create", foodCart(ORDER_NEW, { deviceId: "fake-device" }), { payos: [created()] });
  add("create_new_voucher_percent", "create",
    qrCart(ORDER_NEW, [line("p-ticket", 1, 108000)], 97200, { voucherCodes: [" pct0001 "] }), { payos: [created()] });
  add("create_new_voucher_covers_total", "create", foodCart(ORDER_NEW, { voucherCodes: ["FREE0001X"], quotedTotalAmount: 0 }));
  add("create_new_quote_changed", "create", foodCart(ORDER_NEW, { quotedTotalAmount: 14000 }));
  add("create_new_zero_total", "create", qrCart(ORDER_NEW, [line("p-zero", 1, 0)], 0));
  add("create_new_no_items", "create", qrCart(ORDER_NEW, [], 0));
  add("create_new_hidden_product", "create", qrCart(ORDER_NEW, [line("p-hidden", 1, 10000)], 10000));
  add("create_new_viewer", "create", foodCart(), { uid: "user-3" });
  add("create_new_bad_id", "create", foodCart("ORD-123-ABC"));
  // Từ 2.0.15 cửa hàng của đơn luôn là cửa hàng của máy, kể cả khi app không gửi.
  add("create_new_without_warehouse", "create", (() => { const cart = foodCart(); delete cart.warehouseId; return cart; })(), {
    payos: [created()],
  });
  add("create_new_device_other_store", "create", (() => { const cart = foodCart(); delete cart.warehouseId; return cart; })(), {
    device: DEVICE_OTHER, set: atBothStores("user-1", "cashier"), payos: [created()],
  });
  add("create_new_payos_500_then_ok", "create", foodCart(), { payos: [SERVER_ERROR, created()] });
  add("create_new_network_then_ok", "create", foodCart(), { payos: [NETWORK, created()] });
  add("create_new_timeout_then_ok", "create", foodCart(), { payos: [TIMEOUT, created()] });
  add("create_new_429_retry_after", "create", foodCart(), {
    payos: [failure(429, "429", "Too many requests", { "retry-after": "2" }), created()],
  });
  add("create_new_payos_500_fallback", "create", foodCart(), { payos: [SERVER_ERROR, SERVER_ERROR, SERVER_ERROR] });
  add("create_new_network_fallback", "create", foodCart(), { payos: [NETWORK, NETWORK, NETWORK] });
  add("create_new_timeout_fallback", "create", foodCart(), { payos: [TIMEOUT, TIMEOUT, TIMEOUT] });
  add("create_new_400_fallback", "create", foodCart(), { payos: [BAD_REQUEST] });
  add("create_new_code_231_fallback", "create", foodCart(), {
    payos: [reply(200, JSON.stringify({ code: "231", desc: "Đơn thanh toán đã tồn tại", data: null }))],
  });
  add("create_new_bad_signature_fallback", "create", foodCart(), { payos: [created({}, { signature: "chu-ky-sai" })] });
  add("create_new_no_signature", "create", foodCart(), { payos: [created({}, { signature: null })] });
  add("create_new_qr_missing", "create", foodCart(), { payos: [created({ qrCode: "" }), cancelled()] });
  add("create_new_qr_missing_cancel_fails", "create", foodCart(), { payos: [created({ qrCode: "" }), SERVER_ERROR] });
  add("create_new_qr_missing_cancel_paid", "create", foodCart(), { payos: [created({ qrCode: "" }), info("PAID")] });
  add("create_new_paid_on_create", "create", foodCart(), { payos: [created({ status: "PAID" })] });
  add("create_new_cancelled_on_create", "create", foodCart(), { payos: [created({ status: "CANCELLED" }), cancelled()] });
  add("create_new_amount_differs", "create", foodCart(), { payos: [created({ amount: 15001 })] });
  add("create_new_expired_at_missing", "create", foodCart(), { payos: [created({ expiredAt: null })] });
  add("create_new_no_settings_500", "create", foodCart(), {
    set: { [settingsPath(DEVICE)]: null }, payos: [SERVER_ERROR, SERVER_ERROR, SERVER_ERROR],
  });
  add("create_new_settings_disabled_500", "create", foodCart(), {
    set: { [settingsPath(DEVICE)]: paymentSettings(DEVICE, { enabled: false }) },
    payos: [SERVER_ERROR, SERVER_ERROR, SERVER_ERROR],
  });
  add("create_new_fixed_only_store_settings", "create", foodCart(), {
    set: {
      [settingsPath(DEVICE)]: null,
      [settingsPath(WAREHOUSE)]: paymentSettings("legacy-device", { fixedTransferOnly: true, version: 5 }),
    },
  });
  add("create_new_fixed_only_but_disabled", "create", foodCart(), {
    set: { [settingsPath(DEVICE)]: paymentSettings(DEVICE, { enabled: false, fixedTransferOnly: true }) },
    payos: [created()],
  });
  add("create_new_store_code_blank", "create", foodCart(), {
    set: {
      [`warehouses/${WAREHOUSE}`]: {
        name: "Landmark Store", code: "   ", type: "STORE", status: "ACTIVE", is_deleted: false,
      },
    },
  });

  // create: đơn đã có, soạn tay.
  add("create_existing_cash_draft", "create", foodCart(ORDER_CASH), { set: cash, payos: [created()] });
  add("create_existing_cash_draft_no_token", "create", foodCart(ORDER_CASH), {
    set: { [orderPath(ORDER_CASH)]: cashDraft(ORDER_CASH, { invoiceRequestToken: "ngan" }) }, payos: [created()],
  });
  add("create_existing_other_creator", "create", foodCart(ORDER_CASH), { set: cash, uid: "user-2" });
  add("create_existing_device_other_store", "create", (() => { const cart = foodCart(ORDER_CASH); delete cart.warehouseId; return cart; })(), {
    set: { ...cash, ...atBothStores("user-1", "cashier") }, device: DEVICE_OTHER,
  });
  add("create_existing_old_draft", "create", foodCart(ORDER_CASH), {
    set: { [orderPath(ORDER_CASH)]: (() => { const doc = cashDraft(); delete doc.hkCreateAttempted; return doc; })() },
    payos: [created()],
  });
  add("create_existing_other_store_user", "create", foodCart(ORDER_CASH), { set: cash, uid: "user-4" });
  add("create_existing_paid_cash", "create", foodCart(ORDER_CASH), {
    set: { [orderPath(ORDER_CASH)]: paidCash(ORDER_CASH) },
  });
  add("create_existing_cancelled", "create", foodCart(ORDER_CASH), {
    set: { [orderPath(ORDER_CASH)]: cashDraft(ORDER_CASH, { status: "CANCELLED", cancelledAt: CREATED_EARLIER }) },
  });
  const packageSet = { [orderPath(ORDER_PACKAGE)]: packageDraft() };
  const packageCart = (items = [line("p-card", 1, 500000)]) => qrCart(ORDER_PACKAGE, items, 500000, { uid: "member-1" });
  add("create_package", "create", packageCart(), { set: packageSet, payos: [created()] });
  add("create_package_other_goods", "create", packageCart([line("p-food", 1, 15000)]), { set: packageSet });
  add("create_package_two_units", "create", packageCart([line("p-card", 2, 500000)]), { set: packageSet });
  add("create_package_vietnam_price_changed", "create", packageCart([line("p-card", 1, 450000)]), {
    set: {
      [orderPath(ORDER_PACKAGE)]: packageDraft({
        items: [{ goodsId: "p-card", goodsName: "Gói thành viên", price: 500000, quantity: 1, vietnamSettingsVersion: 2 }],
      }),
    },
  });
  add("create_package_other_user", "create", packageCart(), { set: packageSet, uid: "user-2" });

  // Cài đặt tài khoản cố định.
  add("settings_get_device", "get-fallback-settings", { warehouseId: WAREHOUSE });
  add("settings_get_store_level", "get-fallback-settings", { warehouseId: WAREHOUSE }, {
    set: { [settingsPath(DEVICE)]: null, [settingsPath(WAREHOUSE)]: paymentSettings("legacy-device", { version: 9 }) },
  });
  add("settings_get_none", "get-fallback-settings", { warehouseId: WAREHOUSE }, { set: { [settingsPath(DEVICE)]: null } });
  add("settings_get_missing_warehouse", "get-fallback-settings", {});
  add("settings_get_warehouse_number", "get-fallback-settings", { warehouseId: 7 });
  add("settings_get_no_access", "get-fallback-settings", { warehouseId: WAREHOUSE }, { uid: "user-4" });
  const settingsInput = (overrides = {}) => ({
    warehouseId: WAREHOUSE, enabled: true, fixedTransferOnly: false, bankBin: "970 422", accountNumber: " 0123 456789 ",
    accountName: "  CONG   TY  JOY WORLD ", ...overrides,
  });
  add("settings_save_existing", "save-fallback-settings", settingsInput(), { uid: "user-2" });
  add("settings_save_new_device", "save-fallback-settings", settingsInput({ fixedTransferOnly: true }), {
    uid: "user-2", device: DEVICE_2,
  });
  add("settings_save_version_string", "save-fallback-settings", settingsInput(), {
    uid: "user-2", set: { [settingsPath(DEVICE)]: paymentSettings(DEVICE, { version: "7" }) },
  });
  add("settings_save_version_bad", "save-fallback-settings", settingsInput(), {
    uid: "user-2", set: { [settingsPath(DEVICE)]: paymentSettings(DEVICE, { version: "abc" }) },
  });
  add("settings_save_no_permission", "save-fallback-settings", settingsInput());
  add("settings_save_other_store_lead", "save-fallback-settings", settingsInput({ warehouseId: OTHER_WAREHOUSE }), {
    uid: "user-4", device: DEVICE_OTHER,
  });
  add("settings_save_no_access", "save-fallback-settings", settingsInput(), { uid: "user-4" });
  add("settings_save_only_without_enabled", "save-fallback-settings",
    settingsInput({ enabled: false, fixedTransferOnly: true }), { uid: "user-2" });
  add("settings_save_bad_bin", "save-fallback-settings", settingsInput({ bankBin: "97042" }), { uid: "user-2" });
  add("settings_save_bin_number", "save-fallback-settings", settingsInput({ bankBin: 970422 }), { uid: "user-2" });
  add("settings_save_bad_account", "save-fallback-settings", settingsInput({ accountNumber: "0123-456" }), { uid: "user-2" });
  add("settings_save_short_name", "save-fallback-settings", settingsInput({ accountName: " AB  C " }), { uid: "user-2" });
  add("settings_save_emoji_name", "save-fallback-settings", settingsInput({ accountName: "AB 🍿" }), { uid: "user-2" });
  add("settings_save_long_name", "save-fallback-settings", settingsInput({ accountName: "A".repeat(51) }), { uid: "user-2" });
  add("settings_save_enabled_string", "save-fallback-settings",
    settingsInput({ enabled: "true", fixedTransferOnly: "true" }), { uid: "user-2" });

  // Kết ca trên đơn soạn tay.
  add("closeout_lead_all_users", "reconcile-closeout", closeout(), { uid: "user-2", set: CLOSEOUT_ORDERS });
  add("closeout_cashier_own_today", "reconcile-closeout", closeout({ scope: "CURRENT_USER" }), { set: CLOSEOUT_ORDERS });
  add("closeout_cashier_all_users", "reconcile-closeout", closeout(), { set: CLOSEOUT_ORDERS });
  add("closeout_cashier_print", "reconcile-closeout", closeout({ scope: "CURRENT_USER", purpose: "PRINT" }), {
    set: CLOSEOUT_ORDERS,
  });
  add("closeout_lead_print", "reconcile-closeout", closeout({ purpose: "PRINT" }), { uid: "user-2", set: CLOSEOUT_ORDERS });
  add("closeout_no_purpose", "reconcile-closeout", (() => { const input = closeout(); delete input.purpose; return input; })(), {
    uid: "user-2", set: CLOSEOUT_ORDERS,
  });
  add("closeout_viewer", "reconcile-closeout", closeout(), { uid: "user-3", set: CLOSEOUT_ORDERS });
  add("closeout_missing_warehouse", "reconcile-closeout", { ...TODAY, scope: "ALL_USERS" }, { uid: "user-2" });
  add("closeout_reversed_range", "reconcile-closeout", closeout({ startAt: TODAY.endAt, endAt: TODAY.startAt }), {
    uid: "user-2",
  });
  add("closeout_range_too_long", "reconcile-closeout", closeout({ startAt: "2026-12-08T16:59:59.999Z" }), { uid: "user-2" });
  add("closeout_bad_scope", "reconcile-closeout", closeout({ scope: "ALL" }), { uid: "user-2" });
  add("closeout_bad_purpose", "reconcile-closeout", closeout({ purpose: "EXPORT" }), { uid: "user-2" });
  add("closeout_offset_dates", "reconcile-closeout",
    closeout({ startAt: "2026-12-10T00:00:00+07:00", endAt: "2026-12-11T00:00:00+07:00" }), {
      uid: "user-2", set: CLOSEOUT_ORDERS,
    });

  // Đối soát, xác nhận tay trên đơn soạn tay.
  add("reconcile_check_bad_id", "reconcile-check", { localOrderId: "x" }, { uid: "user-2" });
  add("reconcile_check_missing_order", "reconcile-check", order(ORDER_NEW), { uid: "user-2" });
  add("reconcile_check_viewer", "reconcile-check", order(ORDER_CASH), { uid: "user-3", set: cash });
  add("reconcile_check_cash_order", "reconcile-check", order(ORDER_CASH), {
    uid: "user-2", set: { [orderPath(ORDER_CASH)]: paidCash(ORDER_CASH) },
  });
  add("reconcile_ack_cash_order", "reconcile-ack", order(ORDER_CASH), {
    uid: "user-2", set: { [orderPath(ORDER_CASH)]: paidCash(ORDER_CASH) },
  });
  add("manual_confirm_no_attempt", "manual-confirm", order(ORDER_CASH), {
    uid: "user-2", set: { [orderPath(ORDER_CASH)]: cashDraft(ORDER_CASH, { createdBy: "user-2" }) },
  });
  add("cancel_no_attempt", "cancel", order(ORDER_CASH), { set: cash });
  add("status_no_attempt", "status", order(ORDER_CASH), { set: cash });
  add("status_missing_order", "status", order(ORDER_NEW));
  // Người tạo đơn mà không còn quyền bán hàng cũng không xem được thanh toán.
  add("status_creator_without_sales_permission", "status", order(ORDER_CASH), {
    uid: "user-3", set: { [orderPath(ORDER_CASH)]: cashDraft(ORDER_CASH, { createdBy: "user-3" }) },
  });
  add("status_bad_id", "status", { localOrderId: 42 });
  add("resume_no_attempt", "resume", order(ORDER_CASH), { set: cash });
  add("recreate_no_attempt", "recreate", order(ORDER_CASH), { set: cash, payos: [created()] });
  return cases;
}

/** Các trạng thái thật để làm nền: mỗi lần gọi `setup_*` cũng là một tình huống. */
async function buildStates(run) {
  const fixedOnly = { [settingsPath(DEVICE)]: paymentSettings(DEVICE, { fixedTransferOnly: true }) };
  BASES.food_created = await run(call("setup_create_food", "create", foodCart(ORDER_FOOD), { payos: [created()] }));
  BASES.qr_pending = await run(call("setup_watch_food", "watch", order(ORDER_FOOD), { base: "food_created", now: T_WATCH }));

  BASES.voucher_created = await run(call("setup_create_vouchers", "create",
    qrCart(ORDER_VOUCHER, [line("p-food", 1, 15000), line("p-ticket", 1, 108000)], 108000, { voucherCodes: ["FREE0001X"] }),
    { payos: [created()] }));
  BASES.qr_pending_vouchers = await run(call("setup_watch_vouchers", "watch", order(ORDER_VOUCHER), {
    base: "voucher_created", now: T_WATCH,
  }));

  BASES.lead_created = await run(call("setup_create_lead", "create", foodCart(ORDER_LEAD), {
    uid: "user-2", payos: [created()],
  }));
  BASES.qr_pending_lead = await run(call("setup_watch_lead", "watch", order(ORDER_LEAD), {
    base: "lead_created", now: T_WATCH, uid: "user-2",
  }));
  BASES.manual_confirmed = await run(call("setup_manual_confirm", "manual-confirm", order(ORDER_LEAD), {
    base: "qr_pending_lead", now: T_SOON, uid: "user-2",
  }));

  BASES.fixed_created = await run(call("setup_create_fixed", "create", foodCart(ORDER_FIXED), { set: fixedOnly }));
  BASES.fixed_active = await run(call("setup_watch_fixed", "watch", order(ORDER_FIXED), {
    base: "fixed_created", now: T_WATCH,
  }));
  BASES.fixed_lead_created = await run(call("setup_create_fixed_lead", "create",
    qrCart(ORDER_FIXED_LEAD, [line("p-food", 1, 15000), line("p-ticket", 1, 108000)], 108000, { voucherCodes: ["FREE0001X"] }),
    { set: fixedOnly, uid: "user-2" }));
  BASES.fixed_active_lead = await run(call("setup_watch_fixed_lead", "watch", order(ORDER_FIXED_LEAD), {
    base: "fixed_lead_created", now: T_WATCH, uid: "user-2",
  }));

  BASES.qr_paid = await run(call("setup_status_paid", "status", order(ORDER_FOOD), {
    base: "qr_pending", now: T_SOON, payos: [info("PAID")],
  }));
}

function derivedCalls() {
  const cases = [];
  const add = (...args) => cases.push(call(...args));
  const onFood = (overrides = {}) => ({ base: "qr_pending", now: T_SOON, ...overrides });
  const foodPatch = (mutate) => patched("qr_pending", ORDER_FOOD, mutate);
  const foodLease = (values) => lease("qr_pending", ORDER_FOOD, values);
  const locallyCancelled = (doc) => {
    const attempt = currentAttempt(doc);
    Object.assign(attempt, {
      status: "CANCELLED", updatedAt: iso(NOW + 30 * SECOND_MS), locallyCancelledAt: iso(NOW + 30 * SECOND_MS),
      remoteCancellationConfirmed: false, error: payosPolicy.LOCAL_PAYOS_CANCELLATION_MESSAGE,
    });
  };
  const withoutLink = (attempt) => {
    for (const key of ["paymentLinkId", "checkoutUrl", "qrCode", "bin", "accountNumber", "accountName", "currency",
      "qrReadyAt", "createRequestStartedAt"]) delete attempt[key];
  };

  // status
  add("status_pending_unchanged", "status", order(ORDER_FOOD), onFood({ payos: [info("PENDING")] }));
  add("status_processing", "status", order(ORDER_FOOD), onFood({ payos: [info("PROCESSING")] }));
  add("status_underpaid", "status", order(ORDER_FOOD), onFood({ payos: [info("UNDERPAID", { amountPaid: 5000 })] }));
  add("status_failed_remote", "status", order(ORDER_FOOD), onFood({ payos: [info("FAILED")] }));
  add("status_cancelled_remote", "status", order(ORDER_FOOD), onFood({ payos: [info("CANCELLED", { reason: "Khách hủy" })] }));
  add("status_expired_remote", "status", order(ORDER_FOOD), onFood({ now: T_LINK_OVER, payos: [info("EXPIRED")] }));
  add("status_paid_wrong_amount", "status", order(ORDER_FOOD), onFood({ payos: [info("PAID", { amountPaid: 14000 })] }));
  add("status_payos_timeout", "status", order(ORDER_FOOD), onFood({ payos: [TIMEOUT] }));
  add("status_payos_network", "status", order(ORDER_FOOD), onFood({ payos: [NETWORK] }));
  add("status_payos_500", "status", order(ORDER_FOOD), onFood({ payos: [SERVER_ERROR] }));
  add("status_payos_429_seconds", "status", order(ORDER_FOOD), onFood({
    payos: [failure(429, "429", "Too many requests", { "retry-after": "7" })],
  }));
  add("status_payos_429_http_date", "status", order(ORDER_FOOD), onFood({
    payos: [failure(429, "429", "Too many requests", { "retry-after": "Thu, 10 Dec 2026 03:01:30 GMT" })],
  }));
  add("status_payos_429_no_header", "status", order(ORDER_FOOD), onFood({ payos: [failure(429, "429", "Too many requests")] }));
  add("status_payos_404", "status", order(ORDER_FOOD), onFood({ payos: [NOT_FOUND] }));
  add("status_payos_bad_signature", "status", order(ORDER_FOOD), onFood({
    payos: [info("PENDING", {}, { signature: "chu-ky-sai" })],
  }));
  add("status_payos_code_not_00", "status", order(ORDER_FOOD), onFood({
    payos: [reply(200, JSON.stringify({ code: "101", desc: "Không tìm thấy", data: null }))],
  }));
  add("status_lease_busy_then_fresh", "status", order(ORDER_FOOD), onFood({
    set: foodLease({ leaseId: "lease-noi-khac", leaseUntil: T_SOON + 600, nextAllowedAt: T_SOON + 5000 }),
  }));
  add("status_lease_busy_then_claim", "status", order(ORDER_FOOD), onFood({
    set: foodLease({ leaseId: "lease-noi-khac", leaseUntil: T_SOON + 400, nextAllowedAt: T_SOON + 300 }),
    payos: [info("PENDING")],
  }));
  add("status_lease_busy_timeout", "status", order(ORDER_FOOD), onFood({
    set: foodLease({ leaseId: "lease-noi-khac", leaseUntil: T_SOON + 20_000, nextAllowedAt: T_SOON + 20_000 }),
  }));
  add("status_recently_checked", "status", order(ORDER_FOOD), onFood({
    set: foodLease({ leaseId: null, leaseUntil: 0, nextAllowedAt: T_SOON + 3000, completedAt: T_SOON - 2000 }),
  }));
  add("status_backoff", "status", order(ORDER_FOOD), onFood({
    set: foodLease({ leaseId: null, leaseUntil: 0, nextAllowedAt: 0, backoffUntil: T_SOON + 4000 }),
  }));
  // Từ 2.0.15 chỉ người tạo đơn, trên máy của đúng cửa hàng, làm việc được với thanh toán của đơn.
  add("status_by_lead", "status", order(ORDER_FOOD), onFood({ uid: "user-2" }));
  add("status_by_other_store", "status", order(ORDER_FOOD), onFood({ uid: "user-4" }));
  for (const action of ["status", "timeout", "resume", "recreate", "cancel"]) {
    add(`${action}_device_other_store`, action, order(ORDER_FOOD), onFood({
      device: DEVICE_OTHER, set: atBothStores("user-1", "cashier"),
    }));
  }
  add("status_creating_attempt", "status", order(ORDER_FOOD), onFood({
    set: foodPatch((doc) => { const attempt = currentAttempt(doc); attempt.status = "CREATING"; withoutLink(attempt); }),
  }));
  add("status_clears_last_error", "status", order(ORDER_FOOD), onFood({
    set: foodPatch((doc) => { doc.paymentDetails.lastError = "Không thể kết nối PayOS để kiểm tra trạng thái."; }),
    payos: [info("PENDING")],
  }));
  add("status_cancelled_order", "status", order(ORDER_FOOD), onFood({
    set: foodPatch((doc) => Object.assign(doc, { status: "CANCELLED", syncStatus: "CANCELLED", cancelledAt: iso(NOW + 40 * SECOND_MS) })),
  }));
  add("status_paid_order", "status", order(ORDER_FOOD), { base: "qr_paid", now: T_DISPLAY_OVER });

  // status, đơn có voucher giữ chỗ
  const onVoucher = (overrides = {}) => ({ base: "qr_pending_vouchers", now: T_SOON, ...overrides });
  const voucherInfo = (status, extra = {}) => info(status, { amount: 108000, ...extra });
  add("status_paid_vouchers", "status", order(ORDER_VOUCHER), onVoucher({ payos: [voucherInfo("PAID")] }));
  add("status_paid_after_reservation_expired", "status", order(ORDER_VOUCHER), onVoucher({
    now: NOW + 20 * MINUTE_MS, payos: [voucherInfo("PAID")],
  }));
  add("status_paid_voucher_taken", "status", order(ORDER_VOUCHER), onVoucher({
    set: {
      "pos_voucher_redemptions/FREE0001X": {
        ...docOf("qr_pending_vouchers", "pos_voucher_redemptions/FREE0001X"), order_id: "ORD-1796871400000-OTHER1",
      },
    },
    payos: [voucherInfo("PAID")],
  }));
  add("status_paid_voucher_changed", "status", order(ORDER_VOUCHER), onVoucher({
    set: {
      "pos_voucher_redemptions/FREE0001X": null,
      [voucherSettingPath(WAREHOUSE, "camp-free")]: voucherSetting("camp-free", { product_id: "p-ticket" }),
    },
    payos: [voucherInfo("PAID")],
  }));
  add("status_cancelled_vouchers", "status", order(ORDER_VOUCHER), onVoucher({
    payos: [voucherInfo("CANCELLED", { reason: "Khách hủy" })],
  }));

  // timeout
  add("timeout_pending", "timeout", order(ORDER_FOOD), onFood({ now: T_DISPLAY_OVER, payos: [info("PENDING")] }));
  add("timeout_recently_checked_claims", "timeout", order(ORDER_FOOD), onFood({
    now: T_DISPLAY_OVER,
    set: foodLease({ leaseId: null, leaseUntil: 0, nextAllowedAt: T_DISPLAY_OVER + 3000, completedAt: T_DISPLAY_OVER - 2000 }),
    payos: [info("PENDING")],
  }));
  add("timeout_backoff", "timeout", order(ORDER_FOOD), onFood({
    now: T_DISPLAY_OVER,
    set: foodLease({ leaseId: null, leaseUntil: 0, nextAllowedAt: 0, backoffUntil: T_DISPLAY_OVER + 4000 }),
  }));
  add("timeout_completed_just_now", "timeout", order(ORDER_FOOD), onFood({
    now: T_DISPLAY_OVER,
    set: foodLease({ leaseId: null, leaseUntil: 0, nextAllowedAt: T_DISPLAY_OVER + 5000, completedAt: T_DISPLAY_OVER }),
  }));
  add("timeout_payos_error", "timeout", order(ORDER_FOOD), onFood({ now: T_DISPLAY_OVER, payos: [TIMEOUT] }));
  add("timeout_paid", "timeout", order(ORDER_FOOD), onFood({ now: T_DISPLAY_OVER, payos: [info("PAID")] }));

  // resume
  add("resume_display_over", "resume", order(ORDER_FOOD), onFood({ now: T_DISPLAY_OVER, payos: [info("PENDING")] }));
  add("resume_display_valid", "resume", order(ORDER_FOOD), onFood({ payos: [info("PENDING")] }));
  add("resume_link_over", "resume", order(ORDER_FOOD), onFood({ now: T_LINK_OVER, payos: [info("EXPIRED")] }));
  add("resume_paid", "resume", order(ORDER_FOOD), onFood({ payos: [info("PAID")] }));
  add("resume_payos_timeout", "resume", order(ORDER_FOOD), onFood({ payos: [TIMEOUT] }));
  add("resume_lease_busy_timeout", "resume", order(ORDER_FOOD), onFood({
    set: foodLease({ leaseId: "lease-noi-khac", leaseUntil: T_SOON + 20_000, nextAllowedAt: T_SOON + 20_000 }),
  }));
  add("resume_cancelled_attempt", "resume", order(ORDER_FOOD), onFood({ set: foodPatch(locallyCancelled) }));
  add("resume_corrupt_attempts", "resume", order(ORDER_FOOD), onFood({
    set: foodPatch((doc) => { doc.paymentDetails.attempts = "hong"; }),
  }));

  // recreate
  add("recreate_display_valid", "recreate", order(ORDER_FOOD), onFood({ payos: [info("PENDING")] }));
  add("recreate_display_over", "recreate", order(ORDER_FOOD), onFood({ now: T_DISPLAY_OVER, payos: [info("PENDING")] }));
  add("recreate_link_over", "recreate", order(ORDER_FOOD), onFood({ now: T_LINK_OVER, payos: [info("EXPIRED"), created()] }));
  add("recreate_link_over_still_pending", "recreate", order(ORDER_FOOD), onFood({
    now: T_LINK_OVER, payos: [info("PENDING"), cancelled(), created()],
  }));
  add("recreate_cancel_404", "recreate", order(ORDER_FOOD), onFood({
    now: T_LINK_OVER, payos: [info("PENDING"), NOT_FOUND, created()],
  }));
  add("recreate_cancel_paid", "recreate", order(ORDER_FOOD), onFood({ now: T_LINK_OVER, payos: [info("PENDING"), info("PAID")] }));
  add("recreate_cancel_still_pending", "recreate", order(ORDER_FOOD), onFood({
    now: T_LINK_OVER, payos: [info("PENDING"), info("PENDING")],
  }));
  add("recreate_cancel_500", "recreate", order(ORDER_FOOD), onFood({ now: T_LINK_OVER, payos: [info("PENDING"), SERVER_ERROR] }));
  add("recreate_after_local_cancel", "recreate", order(ORDER_FOOD), onFood({
    set: foodPatch(locallyCancelled), payos: [created()],
  }));
  add("recreate_failed_attempt", "recreate", order(ORDER_FOOD), onFood({
    set: foodPatch((doc) => {
      const attempt = currentAttempt(doc);
      withoutLink(attempt);
      Object.assign(attempt, { status: "FAILED", error: "Connection error.", updatedAt: iso(NOW) });
      doc.paymentDetails.lastError = "Connection error.";
    }),
    payos: [NOT_FOUND, created()],
  }));
  add("recreate_create_500_fallback", "recreate", order(ORDER_FOOD), onFood({
    now: T_LINK_OVER, payos: [info("EXPIRED"), SERVER_ERROR, SERVER_ERROR, SERVER_ERROR],
  }));
  add("recreate_paid_order", "recreate", order(ORDER_FOOD), { base: "qr_paid", now: T_DISPLAY_OVER });
  add("create_after_local_cancel", "create", foodCart(ORDER_FOOD), onFood({ set: foodPatch(locallyCancelled) }));
  add("create_after_remote_cancel", "create", foodCart(ORDER_FOOD), onFood({
    set: foodPatch((doc) => { locallyCancelled(doc); currentAttempt(doc).remoteCancellationConfirmed = true; }),
    payos: [created()],
  }));
  add("create_pending_still_valid", "create", foodCart(ORDER_FOOD), onFood({ payos: [info("PENDING")] }));
  add("create_pending_link_over", "create", foodCart(ORDER_FOOD), onFood({
    now: T_LINK_OVER, payos: [info("EXPIRED"), created()],
  }));
  add("create_pending_paid", "create", foodCart(ORDER_FOOD), onFood({ payos: [info("PAID")] }));
  add("create_creating_fresh", "create", foodCart(ORDER_FOOD), onFood({
    set: foodPatch((doc) => { const attempt = currentAttempt(doc); attempt.status = "CREATING"; withoutLink(attempt); }),
  }));
  // Phiên CREATING cũ vẫn chặn đổi giá (assertOrderCanBeRepriced), dù mã đã quá hạn.
  add("create_creating_stale_link_over", "create", foodCart(ORDER_FOOD), onFood({
    now: T_LINK_OVER,
    set: foodPatch((doc) => { const attempt = currentAttempt(doc); attempt.status = "CREATING"; withoutLink(attempt); }),
  }));
  add("create_paid_order", "create", foodCart(ORDER_FOOD), { base: "qr_paid", now: T_DISPLAY_OVER });

  // cancel
  add("cancel_pending", "cancel", order(ORDER_FOOD), onFood({ payos: [info("PENDING"), cancelled()] }));
  add("cancel_remote_404", "cancel", order(ORDER_FOOD), onFood({ payos: [info("PENDING"), NOT_FOUND] }));
  add("cancel_remote_500_local", "cancel", order(ORDER_FOOD), onFood({ payos: [info("PENDING"), SERVER_ERROR] }));
  add("cancel_remote_timeout_local", "cancel", order(ORDER_FOOD), onFood({ payos: [info("PENDING"), TIMEOUT] }));
  add("cancel_remote_429_local", "cancel", order(ORDER_FOOD), onFood({
    payos: [info("PENDING"), failure(429, "429", "Too many requests", { "retry-after": "3" })],
  }));
  add("cancel_remote_400", "cancel", order(ORDER_FOOD), onFood({ payos: [info("PENDING"), BAD_REQUEST] }));
  add("cancel_remote_still_pending", "cancel", order(ORDER_FOOD), onFood({ payos: [info("PENDING"), info("PENDING")] }));
  add("cancel_remote_paid", "cancel", order(ORDER_FOOD), onFood({ payos: [info("PENDING"), info("PAID")] }));
  add("cancel_sync_paid", "cancel", order(ORDER_FOOD), onFood({ payos: [info("PAID")] }));
  add("cancel_sync_timeout_local", "cancel", order(ORDER_FOOD), onFood({ payos: [TIMEOUT] }));
  add("cancel_sync_404_then_cancel", "cancel", order(ORDER_FOOD), onFood({ payos: [NOT_FOUND, cancelled()] }));
  add("cancel_sync_400", "cancel", order(ORDER_FOOD), onFood({ payos: [BAD_REQUEST] }));
  add("cancel_sync_lease_busy_local", "cancel", order(ORDER_FOOD), onFood({
    set: foodLease({ leaseId: "lease-noi-khac", leaseUntil: T_SOON + 20_000, nextAllowedAt: T_SOON + 20_000 }),
  }));
  add("cancel_sync_backoff", "cancel", order(ORDER_FOOD), onFood({
    set: foodLease({ leaseId: null, leaseUntil: 0, nextAllowedAt: 0, backoffUntil: T_SOON + 4000 }),
    payos: [cancelled()],
  }));
  add("cancel_already_cancelled_remote", "cancel", order(ORDER_FOOD), onFood({
    set: foodPatch((doc) => { locallyCancelled(doc); currentAttempt(doc).remoteCancellationConfirmed = true; }),
  }));
  add("cancel_already_cancelled_local", "cancel", order(ORDER_FOOD), onFood({ set: foodPatch(locallyCancelled) }));
  add("cancel_creating_attempt", "cancel", order(ORDER_FOOD), onFood({
    set: foodPatch((doc) => { const attempt = currentAttempt(doc); attempt.status = "CREATING"; withoutLink(attempt); }),
    payos: [cancelled()],
  }));
  add("cancel_paid_order", "cancel", order(ORDER_FOOD), { base: "qr_paid", now: T_DISPLAY_OVER });
  add("cancel_by_lead", "cancel", order(ORDER_FOOD), onFood({ uid: "user-2" }));
  add("resume_by_lead", "resume", order(ORDER_FOOD), onFood({ uid: "user-2" }));
  add("recreate_by_lead", "recreate", order(ORDER_FOOD), onFood({ now: T_LINK_OVER, uid: "user-2" }));
  add("cancel_vouchers", "cancel", order(ORDER_VOUCHER), onVoucher({
    payos: [voucherInfo("PENDING"), cancelled({ amount: 108000 })],
  }));
  add("cancel_vouchers_local", "cancel", order(ORDER_VOUCHER), onVoucher({ payos: [voucherInfo("PENDING"), SERVER_ERROR] }));

  // watch trên đơn đã có phiên theo dõi
  add("watch_again", "watch", order(ORDER_FOOD), onFood());

  // manual-confirm
  const onLead = (overrides = {}) => ({ base: "qr_pending_lead", now: T_SOON, uid: "user-2", ...overrides });
  const leadPatch = (mutate) => patched("qr_pending_lead", ORDER_LEAD, mutate);
  add("manual_confirm_cashier_no_permission", "manual-confirm", order(ORDER_LEAD), onLead({ uid: "user-1" }));
  add("manual_confirm_not_creator", "manual-confirm", order(ORDER_FOOD), onFood({ uid: "user-2" }));
  add("manual_confirm_device_other_store", "manual-confirm", order(ORDER_LEAD), onLead({
    device: DEVICE_OTHER, set: atBothStores("user-2", "lead"),
  }));
  add("manual_confirm_cancelled_attempt", "manual-confirm", order(ORDER_LEAD), onLead({
    set: leadPatch((doc) => { currentAttempt(doc).status = "CANCELLED"; }),
  }));
  add("manual_confirm_paid_attempt", "manual-confirm", order(ORDER_LEAD), onLead({
    set: leadPatch((doc) => { currentAttempt(doc).status = "PAID"; }),
  }));
  add("manual_confirm_not_sent_to_hk", "manual-confirm", order(ORDER_LEAD), onLead({
    set: leadPatch((doc) => { doc.sendSaleToHk = false; }),
  }));
  add("manual_confirm_completed", "manual-confirm", order(ORDER_LEAD), {
    base: "manual_confirmed", now: T_DUE_PASSED, uid: "user-2",
  });

  // reconcile-check, reconcile-ack, status khi đơn xác nhận tay
  const onConfirmed = (overrides = {}) => ({ base: "manual_confirmed", now: T_DUE_PASSED, uid: "user-2", ...overrides });
  const confirmedPatch = (mutate) => patched("manual_confirmed", ORDER_LEAD, mutate);
  const confirmedLease = (values) => lease("manual_confirmed", ORDER_LEAD, values);
  add("reconcile_check_paid", "reconcile-check", order(ORDER_LEAD), onConfirmed({ payos: [info("PAID")] }));
  add("reconcile_check_pending", "reconcile-check", order(ORDER_LEAD), onConfirmed({ payos: [info("PENDING")] }));
  add("reconcile_check_not_due", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    now: NOW + 2 * MINUTE_MS, payos: [info("PENDING")],
  }));
  add("reconcile_check_two_hours", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    now: T_SOON + 2 * HOUR_MS, payos: [info("PENDING")],
  }));
  // Đúng 1 giờ sau hạn vẫn giãn 1 phút; quá 1 giờ mới thành 5 phút.
  add("reconcile_check_one_hour_after_due", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    now: T_SOON + 65 * MINUTE_MS, payos: [info("PENDING")],
  }));
  // Từ 2.0.15 chỉ đối soát trong 24 giờ kể từ lúc trả tiền.
  add("reconcile_check_last_before_deadline", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    now: T_SOON + 24 * HOUR_MS - 4 * MINUTE_MS, payos: [info("PENDING")],
  }));
  add("reconcile_check_next_check_at_deadline", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    now: T_SOON + 24 * HOUR_MS - 5 * MINUTE_MS, payos: [info("PENDING")],
  }));
  add("reconcile_check_next_check_before_deadline", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    now: T_SOON + 24 * HOUR_MS - 5 * MINUTE_MS - 1, payos: [info("PENDING")],
  }));
  add("reconcile_check_short_timeout_near_deadline", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    now: T_SOON + 24 * HOUR_MS - 2000, payos: [info("PENDING")],
  }));
  add("reconcile_check_next_day", "reconcile-check", order(ORDER_LEAD), onConfirmed({ now: T_SOON + 26 * HOUR_MS }));
  add("reconcile_check_next_day_again", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    now: T_SOON + 26 * HOUR_MS, set: confirmedPatch((doc) => { doc.payosReconciliation.nextCheckAt = null; }),
  }));
  add("reconcile_check_next_day_legacy", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    now: T_SOON + 26 * HOUR_MS, set: confirmedPatch((doc) => { delete doc.payosReconciliation; }),
  }));
  add("reconcile_check_next_day_stored_payment", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    now: T_SOON + 26 * HOUR_MS,
    set: confirmedPatch((doc) => Object.assign(currentAttempt(doc), {
      status: "PAID", paidAt: iso(T_SOON + 30 * SECOND_MS), paidAmount: 15000, confirmationSource: "API_CHECK",
    })),
  }));
  add("reconcile_check_bad_paid_at", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    set: confirmedPatch((doc) => { doc.paidAt = "khong-phai-ngay"; delete doc.payosReconciliation; }), payos: [info("PENDING")],
  }));
  add("reconcile_check_no_dates", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    set: confirmedPatch((doc) => { delete doc.paidAt; delete doc.paymentDetails.manualConfirmation; }),
  }));
  add("reconcile_check_payos_500", "reconcile-check", order(ORDER_LEAD), onConfirmed({ payos: [SERVER_ERROR] }));
  add("reconcile_check_payos_timeout", "reconcile-check", order(ORDER_LEAD), onConfirmed({ payos: [TIMEOUT] }));
  add("reconcile_check_paid_mismatch", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    payos: [info("PAID", { amountPaid: 1 })],
  }));
  add("reconcile_check_stored_webhook", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    set: confirmedPatch((doc) => Object.assign(currentAttempt(doc), {
      status: "PAID", paidAt: iso(T_SOON + 30 * SECOND_MS), paidAmount: 15000, confirmationSource: "WEBHOOK",
      webhookReceivedAt: iso(T_SOON + 30 * SECOND_MS), reference: "FT26344WEBHOOK",
    })),
  }));
  add("reconcile_check_lease_busy", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    set: confirmedLease({ leaseId: "lease-noi-khac", leaseUntil: T_DUE_PASSED + 20_000, nextAllowedAt: T_DUE_PASSED + 20_000 }),
  }));
  add("reconcile_check_backoff", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    set: confirmedLease({ leaseId: null, leaseUntil: 0, nextAllowedAt: 0, backoffUntil: T_DUE_PASSED + 4000 }),
  }));
  add("reconcile_check_two_attempts", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    set: confirmedPatch((doc) => {
      const first = clone(currentAttempt(doc));
      first.orderCode = first.orderCode - 30_000_000;
      first.paymentLinkId = linkIdOf(first.orderCode);
      first.status = "EXPIRED";
      doc.paymentDetails.attempts.unshift(first);
      doc.payosOrderCodes = [first.orderCode, ...doc.payosOrderCodes];
    }),
    payos: [info("PENDING"), info("PAID")],
  }));
  add("reconcile_check_cashier_other_order", "reconcile-check", order(ORDER_LEAD), onConfirmed({ uid: "user-1" }));
  add("reconcile_check_other_store_order", "reconcile-check", order(ORDER_LEAD), onConfirmed({
    set: confirmedPatch((doc) => { doc.warehouseId = OTHER_WAREHOUSE; }),
  }));
  add("reconcile_check_verified", "reconcile-check", order(ORDER_FOOD), { base: "qr_paid", now: T_DISPLAY_OVER, uid: "user-2" });
  add("reconcile_ack", "reconcile-ack", order(ORDER_LEAD), onConfirmed());
  add("reconcile_ack_bad_id", "reconcile-ack", { localOrderId: "ORD-1-ABC" }, onConfirmed());
  add("reconcile_ack_viewer", "reconcile-ack", order(ORDER_LEAD), onConfirmed({ uid: "user-3" }));
  add("reconcile_ack_cashier_other_order", "reconcile-ack", order(ORDER_LEAD), onConfirmed({ uid: "user-1" }));
  add("reconcile_ack_cashier_today", "reconcile-ack", order(ORDER_LEAD), onConfirmed({
    uid: "user-1", set: confirmedPatch((doc) => { doc.createdBy = "user-1"; }),
  }));
  add("reconcile_ack_legacy", "reconcile-ack", order(ORDER_LEAD), onConfirmed({
    set: confirmedPatch((doc) => { delete doc.payosReconciliation; }),
  }));
  add("reconcile_ack_legacy_next_day", "reconcile-ack", order(ORDER_LEAD), onConfirmed({
    now: T_SOON + 26 * HOUR_MS, set: confirmedPatch((doc) => { delete doc.payosReconciliation; }),
  }));
  add("reconcile_ack_legacy_no_dates", "reconcile-ack", order(ORDER_LEAD), onConfirmed({
    set: confirmedPatch((doc) => {
      delete doc.payosReconciliation;
      delete doc.paidAt;
      delete doc.paymentDetails.manualConfirmation;
    }),
  }));
  add("reconcile_ack_again", "reconcile-ack", order(ORDER_LEAD), onConfirmed({
    set: confirmedPatch((doc) => { doc.payosReconciliation.acknowledgedBy = ["user-2"]; }),
  }));
  add("reconcile_ack_not_needed", "reconcile-ack", order(ORDER_FOOD), { base: "qr_paid", now: T_DISPLAY_OVER, uid: "user-2" });
  add("status_needs_reconciliation", "status", order(ORDER_LEAD), onConfirmed({ payos: [info("PAID")] }));
  add("create_manual_confirmed", "create", foodCart(ORDER_LEAD), onConfirmed());
  add("closeout_reconciles_unverified", "reconcile-closeout", closeout(), onConfirmed({
    set: CLOSEOUT_ORDERS, payos: [info("PAID")],
  }));
  add("closeout_unverified_still_pending", "reconcile-closeout", closeout(), onConfirmed({
    set: CLOSEOUT_ORDERS, payos: [info("PENDING")],
  }));
  // Kết ca hôm sau: đơn quá 24 giờ chưa xác minh thì không hỏi PayOS nữa; đơn đã có bằng chứng trả tiền vẫn được sửa.
  add("closeout_next_day_unverified", "reconcile-closeout", closeout(), onConfirmed({ now: T_SOON + 26 * HOUR_MS }));
  add("closeout_next_day_stored_payment", "reconcile-closeout", closeout(), onConfirmed({
    now: T_SOON + 26 * HOUR_MS,
    set: confirmedPatch((doc) => Object.assign(currentAttempt(doc), {
      status: "PAID", paidAt: iso(T_SOON + 30 * SECOND_MS), paidAmount: 15000, confirmationSource: "WEBHOOK",
    })),
  }));
  add("closeout_verified_qr", "reconcile-closeout", closeout(), { base: "qr_paid", now: T_DISPLAY_OVER, uid: "user-2" });

  // tài khoản cố định
  const onFixed = (overrides = {}) => ({ base: "fixed_active", now: T_SOON, ...overrides });
  const onFixedLead = (overrides = {}) => ({ base: "fixed_active_lead", now: T_SOON, uid: "user-2", ...overrides });
  add("status_fixed", "status", order(ORDER_FIXED), onFixed());
  add("timeout_fixed", "timeout", order(ORDER_FIXED), onFixed());
  add("resume_fixed", "resume", order(ORDER_FIXED), onFixed());
  add("recreate_fixed", "recreate", order(ORDER_FIXED), onFixed());
  add("create_fixed_again", "create", foodCart(ORDER_FIXED), onFixed());
  add("cancel_fixed", "cancel", order(ORDER_FIXED), onFixed());
  add("cancel_fixed_by_lead", "cancel", order(ORDER_FIXED), onFixed({ uid: "user-2" }));
  add("manual_confirm_fixed_cashier", "manual-confirm", order(ORDER_FIXED), onFixed());
  add("manual_confirm_fixed_not_creator", "manual-confirm", order(ORDER_FIXED), onFixed({ uid: "user-2" }));
  add("manual_confirm_fixed", "manual-confirm", order(ORDER_FIXED_LEAD), onFixedLead());
  add("cancel_fixed_vouchers", "cancel", order(ORDER_FIXED_LEAD), onFixedLead());
  add("manual_confirm_after_fixed_confirm", "manual-confirm", order(ORDER_FIXED_LEAD), onFixedLead({
    set: patched("fixed_active_lead", ORDER_FIXED_LEAD, (doc) => {
      doc.status = "LOCAL_PAID";
      doc.fixedTransferDetails.status = "MANUALLY_CONFIRMED";
    }),
  }));
  return cases;
}

// ---------- Luật thuần ----------

function outcomeOf(work) {
  try {
    return { result: toFixture(work()) };
  } catch (error) {
    if (error instanceof HttpsError) return errorOutcome(error);
    return { error: { type: error?.constructor?.name ?? typeof error, message: error?.message ?? String(error) } };
  }
}

function ruleCases() {
  const at = NOW;
  const nextAction = [];
  const windows = [
    [undefined, undefined], [iso(at + 10 * MINUTE_MS), iso(at + 3 * MINUTE_MS)], [iso(at + 10 * MINUTE_MS), iso(at - 1)],
    [iso(at), iso(at + 1)], [iso(at + 1), iso(at)], ["khong-phai-ngay", iso(at + 1)], [iso(at + 1), "khong-phai-ngay"],
  ];
  for (const orderStatus of ["DRAFT", "LOCAL_PAID", "SYNC_FAILED", "CANCELLED"]) {
    for (const paymentStatus of [undefined, "CREATING", "PENDING", "PROCESSING", "UNDERPAID", "PAID", "CANCELLED", "EXPIRED", "FAILED"]) {
      for (const [linkExpiresAt, displayExpiresAt] of windows) {
        const input = { orderStatus, paymentStatus, linkExpiresAt, displayExpiresAt, nowMs: at };
        nextAction.push({ input: toFixture(input), expected: payosPolicy.inferPayOSNextAction(input) });
      }
    }
  }

  const description = [];
  for (const code of ["LM81", "  LM81  ", "ABCDEFGHIJ", "", "   ", "Cửa hàng 1", "A B"]) {
    for (const id of [ORDER_FOOD, "ORD-1234567890-ABC123", "ngan"]) {
      description.push({ input: [code, id], expected: payosPolicy.buildPayOSPaymentDescription(code, id) });
    }
  }

  const amountValid = [
    [15000, 15000, 15000], [15000, 15000, 14999], [15000, 14999, 15000], [0, 0, 0], [-5, -5, -5], [1.5, 1.5, 1.5],
    [2 ** 53, 2 ** 53, 2 ** 53], [2 ** 53 - 1, 2 ** 53 - 1, 2 ** 53 - 1], [NaN, NaN, NaN], [15000, 15000, "15000"],
  ].map((input) => ({ input: toFixture(input), expected: payosPolicy.isPayOSPaymentAmountValid(...input) }));

  const decisionBase = {
    orderStatus: "DRAFT", expectedOrderCode: 101, expectedPaymentLinkId: "plink-101", expectedAmount: 15000,
    attemptAmount: 15000, webhookCode: "00", webhookOrderCode: 101, webhookPaymentLinkId: "plink-101",
    webhookAmount: 15000, webhookCurrency: "VND",
  };
  const decisionCases = [
    {}, { orderStatus: "LOCAL_PAID" }, { orderStatus: "SYNC_SUCCESS" }, { orderStatus: "CANCELLED" },
    { webhookCode: "01" }, { webhookOrderCode: 102 }, { webhookOrderCode: 0 }, { webhookOrderCode: 1.5 },
    { webhookCurrency: "USD" }, { webhookPaymentLinkId: "khac" }, { expectedPaymentLinkId: undefined, webhookPaymentLinkId: "khac" },
    { webhookAmount: 14000 }, { attemptAmount: 14000 }, { orderStatus: "CANCELLED", webhookAmount: 1 },
  ];
  const webhookDecision = decisionCases.map((overrides) => {
    const input = { ...decisionBase, ...overrides };
    return { input: toFixture(input), expected: payosPolicy.decidePayOSWebhookPayment(input) };
  });

  const manualConfirm = [];
  for (const orderStatus of ["DRAFT", "LOCAL_PAID", "CANCELLED"]) {
    for (const isOrderCreator of [true, false]) {
      for (const paymentStatus of [undefined, "", "CREATING", "PENDING", "PAID", "CANCELLED", "EXPIRED", "FAILED"]) {
        const input = { orderStatus, isOrderCreator, paymentStatus };
        manualConfirm.push({ input: toFixture(input), expected: payosPolicy.canManuallyConfirmPayOSPayment(input) });
      }
    }
  }

  const settingsBase = {
    deviceId: " device-1 ", warehouseId: " wh-store-1 ", enabled: true, fixedTransferOnly: false,
    bankBin: " 970 422 ", accountNumber: "0123\t456789", accountName: "  CONG   TY\tJOY  ",
  };
  const normalizeSettings = [
    {}, { deviceId: "  " }, { warehouseId: "" }, { enabled: false, fixedTransferOnly: true }, { enabled: "true" },
    { bankBin: "97042" }, { bankBin: "９７０４２２" }, { bankBin: "970422\u00a0" }, { accountNumber: "12345" },
    { accountNumber: "1".repeat(19) }, { accountNumber: "1".repeat(20) }, { accountNumber: "ABC-123456" },
    { accountName: "Abcd" }, { accountName: "AB 🍿" }, { accountName: "A".repeat(50) }, { accountName: "A".repeat(51) },
    { accountName: "\u3000ANH\u3000BA\u3000" },
  ].map((overrides) => {
    const input = { ...settingsBase, ...overrides };
    return { input: toFixture(input), expected: outcomeOf(() => fixedTransferPolicy.normalizeFixedTransferSettings(input)) };
  });

  const linkBase = {
    bankBin: "970422", accountNumber: "0123456789", accountName: "CONG TY JOY WORLD & CO+1", amount: 15000,
    description: "LM81 871300QRF001",
  };
  const vietqrLink = [
    {}, { amount: 0 }, { amount: 1.5 }, { amount: 2 ** 53 }, { amount: -1 }, { accountName: "Nguyễn Văn Á ~*'()!" },
    { description: "a/b?c=d&e#f" }, { bankBin: "97/0422", accountNumber: "a b" },
  ].map((overrides) => {
    const input = { ...linkBase, ...overrides };
    return { input: toFixture(input), expected: outcomeOf(() => fixedTransferPolicy.buildVietQrQuickLink(input)) };
  });

  const claimCheck = [];
  const leases = [
    {}, { leaseUntil: at }, { leaseUntil: at + 1 }, { backoffUntil: at + 1 }, { backoffUntil: at },
    { nextAllowedAt: at + 1 }, { nextAllowedAt: at }, { leaseUntil: at - 1, nextAllowedAt: at + 5000, completedAt: at - 1 },
  ];
  for (const value of leases) {
    for (const requireFresh of [false, true]) {
      claimCheck.push({ input: [value, at, requireFresh], expected: checkLease.canClaimPayOSCheck(value, at, requireFresh) });
    }
  }

  const retryDelay = [
    { error: null }, { error: "loi" }, { error: { status: 500 } }, { error: { status: "429" } }, { error: { status: 429 } },
    ...["7", " 7 ", "0.5", "20", "1e1", "0x10", "Infinity", "-1", "", "abc", "Thu, 10 Dec 2026 03:00:30 GMT",
      "Thu, 10 Dec 2026 02:59:00 GMT", "2026-12-10T03:00:30.000Z", "10 Dec 2026 03:00:12 GMT"]
      .map((value) => ({ error: { status: 429, headers: { "retry-after": value } } })),
    { error: { status: 429, headers: { "x-other": "1" } } },
  ].map((input) => {
    const error = input.error && typeof input.error === "object" && input.error.headers
      ? { ...input.error, headers: new Headers(input.error.headers) }
      : input.error;
    return { input, expected: checkLease.payOSRetryDelay(error, at) };
  });

  // Đơn thật từ các nền, cộng vài biến thể, cho các luật đối soát, đổi giá, doanh thu.
  const sampleOrders = {
    qr_pending: docOf("qr_pending", orderPath(ORDER_FOOD)),
    qr_paid: docOf("qr_paid", orderPath(ORDER_FOOD)),
    manual_confirmed: docOf("manual_confirmed", orderPath(ORDER_LEAD)),
    fixed_active: docOf("fixed_active", orderPath(ORDER_FIXED)),
    cash_draft: cashDraft(),
    cash_paid: paidCash(ORDER_CASH),
    refunded: CLOSEOUT_ORDERS[orderPath("ORD-1796868000000-CLS004")],
  };
  const variant = (name, from, mutate) => {
    const doc = clone(sampleOrders[from]);
    mutate(doc);
    sampleOrders[name] = doc;
  };
  variant("confirmed_refunded", "manual_confirmed", (doc) => { doc.paymentStatus = "REFUNDED"; });
  variant("confirmed_paid_status", "manual_confirmed", (doc) => { doc.paymentStatus = "PAID"; });
  variant("confirmed_cancelled_sync", "manual_confirmed", (doc) => { doc.syncStatus = "CANCELLED"; });
  variant("confirmed_cancelled_at", "manual_confirmed", (doc) => { doc.cancelledAt = iso(NOW); });
  variant("confirmed_fixed_confirmed", "manual_confirmed", (doc) => {
    doc.fixedTransferDetails = { status: "MANUALLY_CONFIRMED" };
  });
  variant("confirmed_without_link", "manual_confirmed", (doc) => { for (const attempt of doc.paymentDetails.attempts) delete attempt.paymentLinkId; });
  variant("confirmed_no_paid_at", "manual_confirmed", (doc) => { delete doc.paidAt; });
  variant("confirmed_bad_paid_at", "manual_confirmed", (doc) => { doc.paidAt = "khong-phai-ngay"; delete doc.paymentDetails.manualConfirmation; });
  variant("confirmed_bad_paid_at_with_confirmation", "manual_confirmed", (doc) => { doc.paidAt = "khong-phai-ngay"; });
  variant("confirmed_paid_at_null", "manual_confirmed", (doc) => { doc.paidAt = null; });
  variant("confirmed_webhook_attempt", "manual_confirmed", (doc) => Object.assign(currentAttempt(doc), {
    status: "PAID", paidAmount: 15000, confirmationSource: "WEBHOOK",
  }));
  variant("confirmed_manual_source_attempt", "manual_confirmed", (doc) => Object.assign(currentAttempt(doc), {
    status: "PAID", paidAmount: 15000, confirmationSource: "MANUAL",
  }));
  variant("confirmed_wrong_paid_amount", "manual_confirmed", (doc) => Object.assign(currentAttempt(doc), {
    status: "PAID", paidAmount: 14000, confirmationSource: "API_CHECK",
  }));
  variant("pending_remote_cancelled", "qr_pending", (doc) => {
    Object.assign(currentAttempt(doc), { status: "CANCELLED", remoteCancellationConfirmed: true });
  });
  variant("pending_local_cancelled", "qr_pending", (doc) => {
    Object.assign(currentAttempt(doc), { status: "CANCELLED", remoteCancellationConfirmed: false });
  });
  variant("pending_expired", "qr_pending", (doc) => { currentAttempt(doc).status = "EXPIRED"; });
  variant("pending_failed_with_link", "qr_pending", (doc) => { currentAttempt(doc).status = "FAILED"; });
  variant("pending_failed_without_link", "qr_pending", (doc) => {
    const attempt = currentAttempt(doc);
    attempt.status = "FAILED";
    delete attempt.paymentLinkId;
  });
  variant("fixed_cancelled", "fixed_active", (doc) => { doc.fixedTransferDetails.status = "CANCELLED"; });
  variant("draft_status_payment", "cash_draft", (doc) => { doc.paymentStatus = "DRAFT"; });
  variant("paid_refunded_status", "cash_paid", (doc) => { doc.paymentStatus = "REFUNDED"; });
  variant("paid_no_payment_status", "cash_paid", (doc) => { delete doc.paymentStatus; });

  const reconciliationRules = Object.entries(sampleOrders).map(([name, doc]) => ({
    name,
    order: doc,
    expected: toFixture({
      isPayOSOrder: reconciliationPolicy.isPayOSOrder(doc),
      needsReconciliation: reconciliationPolicy.needsPayOSReconciliation(doc),
      dueAt: reconciliationPolicy.payOSReconciliationDueAt(doc),
      deadline: reconciliationPolicy.payOSReconciliationDeadline(doc),
      confirmedAttempt: reconciliationPolicy.confirmedPayOSAttempt(doc) ?? null,
      reprice: outcomeOf(() => orderFunctions.assertOrderCanBeRepriced(doc)),
      revenueEligible: orderLifecycle.isRevenueEligibleOrder(doc),
      localOnlySync: orderLifecycle.localOnlySyncUpdate(doc),
    }),
  }));

  const closeoutAccess = [];
  const permissionSets = {
    none: {},
    close: { [WAREHOUSE]: { "pos.shift.close": true } },
    close_print: { [WAREHOUSE]: { "pos.shift.close": true, "pos.shift.print": true } },
    own: { [WAREHOUSE]: { "pos.shift.read_own_today": true } },
    own_print: { [WAREHOUSE]: { "pos.shift.read_own_today": true, "pos.shift.print_own_today": true } },
    global_star: { global: { "*": true } },
    other_store: { [OTHER_WAREHOUSE]: { "*": true } },
    string_true: { [WAREHOUSE]: { "pos.shift.close": "true" } },
  };
  const ranges = {
    today: TODAY,
    morning: { startAt: "2026-12-10T00:00:00.000Z", endAt: "2026-12-10T03:00:00.000Z" },
    yesterday: { startAt: "2026-12-08T17:00:00.000Z", endAt: "2026-12-09T17:00:00.000Z" },
    spanning: { startAt: "2026-12-09T16:00:00.000Z", endAt: "2026-12-10T03:00:00.000Z" },
  };
  for (const [permissionName, permissions] of Object.entries(permissionSets)) {
    for (const [rangeName, range] of Object.entries(ranges)) {
      for (const scope of ["CURRENT_USER", "ALL_USERS"]) {
        for (const purpose of ["VIEW", "PRINT"]) {
          closeoutAccess.push({
            input: { permissions: permissionName, range: rangeName, scope, purpose },
            expected: reportAccess.canAccessCloseout(permissions, WAREHOUSE, { ...range, scope }, purpose, new Date(at)),
          });
        }
      }
    }
  }

  return {
    next_action: nextAction,
    description,
    amount_valid: amountValid,
    webhook_decision: webhookDecision,
    manual_confirm: manualConfirm,
    normalize_settings: normalizeSettings,
    vietqr_link: vietqrLink,
    claim_check: claimCheck,
    retry_delay: retryDelay,
    reconciliation: reconciliationRules,
    closeout_access: { permissions: permissionSets, ranges, cases: closeoutAccess, now: iso(at) },
  };
}

function jposCommit() {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function runCall(scenario) {
  const documents = { ...BASES[scenario.base] };
  for (const [documentPath, data] of Object.entries(scenario.set)) {
    if (data === null) delete documents[documentPath];
    else documents[documentPath] = data;
  }
  await seed(documents);
  const before = await dump();
  Object.assign(record, {
    seed: scenario.name, steps: [...scenario.payos], payos: [], sleeps: [], shadow: [], random: {}, problems: [],
  });
  timers.setTime(RealDate.parse(scenario.now));
  Math.random = () => 0.4;
  record.active = true;
  let expected;
  try {
    expected = await invoke(clone(scenario.data), scenario.uid);
  } finally {
    record.active = false;
    Math.random = real.random;
  }
  if (record.steps.length > 0) record.problems.push(`còn ${record.steps.length} phản hồi PayOS chưa dùng`);
  const problems = record.problems.map((problem) => `${scenario.name}: ${problem} -> ${JSON.stringify(expected)}`);
  const ended = iso(Date.now());
  const after = await dump();
  const entry = {
    name: scenario.name,
    base: scenario.base,
    set: clone(scenario.set),
    now: scenario.now,
    uid: scenario.uid,
    data: clone(scenario.data),
    expected,
    writes: changes(before, after),
    payos: record.payos,
    sleeps: record.sleeps,
    shadow: record.shadow,
    random: record.random,
    ended,
  };
  return { entry, after, problems };
}

test("sinh bộ tình huống thanh toán QR qua backend JJL", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  timers = t.mock.timers;
  const calls = [];
  const names = new Set();
  const problems = [];
  const run = async (scenario) => {
    if (names.has(scenario.name)) throw new Error(`Trùng tên tình huống ${scenario.name}`);
    names.add(scenario.name);
    const { entry, after, problems: found } = await runCall(scenario);
    calls.push(entry);
    problems.push(...found);
    return after;
  };
  for (const scenario of baseCalls()) await run(scenario);
  await buildStates(run);
  for (const scenario of derivedCalls()) await run(scenario);
  timers.setTime(NOW);
  if (process.env.POS_PAYOS_SCENARIOS_DEBUG) {
    fs.writeFileSync(process.env.POS_PAYOS_SCENARIOS_DEBUG, `${JSON.stringify(calls.map((entry) => ({
      name: entry.name, expected: entry.expected, payos: entry.payos.map((item) => `${item.method} ${item.url} ${item.reply.kind}`),
      sleeps: entry.sleeps.length, shadow: entry.shadow.map((item) => `${item.path}:${item.command.operation}`),
      writes: Object.keys(entry.writes), random: Object.fromEntries(Object.entries(entry.random).map(([key, list]) => [key, list.length])),
    })), null, 1)}\n`, "utf8");
  }
  assert.deepEqual(problems, [], "phản hồi PayOS soạn sẵn không khớp số lần JPOS gọi");
  const rules = ruleCases();
  const byName = Object.fromEntries(calls.map((entry) => [entry.name, entry]));
  const operations = (name) => byName[name].shadow.map((item) => item.command.operation);

  // Vài điểm chắc chắn, để biết bộ sinh chạy đúng đường.
  assert.equal(byName.setup_create_food.expected.result.payment.status, "PENDING");
  assert.deepEqual(operations("setup_create_food"), ["qr-stage", "payos-reserve", "payos-link"]);
  assert.equal(byName.setup_create_food.payos[0].timeout, 30_000);
  assert.ok(byName.setup_create_food.payos[0].url.endsWith("/v2/payment-requests"));
  assert.equal(byName.setup_watch_food.random.watch.length, 1);
  assert.deepEqual(operations("setup_watch_food"), ["payment-watch"]);
  assert.equal(byName.setup_manual_confirm.expected.result.paymentVerificationStatus, "UNVERIFIED");
  assert.equal(byName.setup_create_fixed.expected.result.fixedTransfer.reason, "FIXED_TRANSFER_ONLY");
  assert.equal(byName.setup_status_paid.expected.result.orderStatus, "LOCAL_PAID");
  assert.ok(byName.create_new_long_name.payos[0].body.includes("\\ud83c\""));
  assert.equal(byName.create_new_ticket_lucky.random.ticket.length, 2);
  assert.equal(byName.create_new_payos_500_fallback.payos.length, 3);
  assert.equal(byName.create_new_payos_500_fallback.expected.result.fixedTransfer.reason, "PAYOS_CREATE_FAILED");
  assert.deepEqual(byName.create_new_429_retry_after.sleeps, [{ from: "payos", ms: 2000 }]);
  assert.equal(byName.create_new_qr_missing.expected.result.fixedTransfer.reason, "PAYOS_QR_MISSING");
  assert.equal(byName.status_payos_timeout.payos[0].timeout, 4000);
  assert.equal(byName.status_payos_timeout.expected.error.status, "UNAVAILABLE");
  assert.equal(byName.status_lease_busy_then_fresh.sleeps.length, 3);
  assert.equal(byName.status_lease_busy_timeout.sleeps.length, 36);
  assert.equal(byName.status_lease_busy_timeout.expected.error.message, "Đang kiểm tra trạng thái PayOS. Vui lòng thử lại.");
  assert.equal(byName.timeout_backoff.expected.error.status, "RESOURCE_EXHAUSTED");
  assert.ok(byName.status_paid_vouchers.writes["audit_logs/pos-voucher-FREE0001X"]);
  assert.equal(byName.status_cancelled_vouchers.random.audit.length, 1);
  assert.equal(byName.cancel_pending.payos[0].timeout, 5000);
  assert.equal(byName.cancel_pending.expected.result.cancellationMode, "REMOTE_CONFIRMED");
  assert.equal(byName.cancel_remote_500_local.expected.result.cancellationMode, "LOCAL_ONLY");
  assert.equal(byName.cancel_sync_lease_busy_local.expected.result.cancellationMode, "LOCAL_ONLY");
  assert.equal(byName.resume_payos_timeout.expected.error.message, "Không thể xử lý thanh toán PayOS. Vui lòng thử lại.");
  assert.equal(byName.reconcile_check_paid.payos[0].timeout, 3000);
  assert.equal(byName.reconcile_check_paid.expected.result.verified, true);
  assert.equal(byName.reconcile_check_lease_busy.sleeps.length, 36);
  const nextCheckOf = (name) => byName[name].writes[orderPath(ORDER_LEAD)].payosReconciliation.nextCheckAt;
  assert.equal(nextCheckOf("reconcile_check_one_hour_after_due"), iso(T_SOON + 66 * MINUTE_MS));
  assert.equal(nextCheckOf("reconcile_check_next_check_at_deadline"), null);
  assert.equal(nextCheckOf("reconcile_check_next_check_before_deadline"), iso(T_SOON + 24 * HOUR_MS - 1));
  assert.equal(byName.reconcile_check_short_timeout_near_deadline.payos[0].timeout, 2000);
  assert.equal(nextCheckOf("reconcile_check_next_day"), null);
  assert.deepEqual(operations("reconcile_check_next_day"), ["payos-reconcile-retry"]);
  assert.deepEqual(byName.reconcile_check_next_day_again.writes, {});
  assert.equal(byName.reconcile_check_next_day_stored_payment.expected.result.verified, true);
  assert.deepEqual(byName.closeout_next_day_unverified.writes, {});
  assert.equal(byName.create_new_without_warehouse.expected.result.payment.status, "PENDING");
  assert.equal(byName.create_new_device_other_store.writes[orderPath(ORDER_NEW)].warehouseId, OTHER_WAREHOUSE);
  for (const name of ["status_by_lead", "cancel_by_lead", "status_device_other_store", "create_existing_device_other_store"]) {
    assert.equal(byName[name].expected.error.message, "Bạn không có quyền truy cập thanh toán của đơn hàng này.", name);
  }
  assert.equal(byName.closeout_reconciles_unverified.payos.length, 1);
  assert.equal(byName.frame_runtime_flag_off.expected.result.paymentRuntime.pollingIntervalMs, 15000);
  assert.equal(byName.settings_save_emoji_name.expected.result.settings.accountName, "AB 🍿");
  for (const entry of calls) {
    for (const item of entry.shadow) {
      assert.ok(["payment", "package"].includes(item.path), `${entry.name}: lệnh ${item.path}`);
    }
  }

  const output = {
    source: {
      jpos_commit: jposCommit(),
      generator: "functions/test/posPayosScenarios.emulator.js",
      generated_at: iso(NOW),
      tz: process.env.TZ,
      payos_library: require("@payos/node/package.json").version,
    },
    payos: { credentials: CREDENTIALS, base_url: payos.baseURL, timeout: payos.timeout, max_retries: payos.maxRetries },
    shadow: { url: SHADOW_URL, store_tokens: JSON.parse(process.env.SHADOW_STORE_TOKENS) },
    bases: BASES,
    rules,
    calls,
  };
  if (process.env.POS_PAYOS_SCENARIOS_OUT) {
    fs.writeFileSync(process.env.POS_PAYOS_SCENARIOS_OUT, `${JSON.stringify(output, null, 1)}\n`, "utf8");
  }
});
