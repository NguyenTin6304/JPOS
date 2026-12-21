/* eslint-disable @typescript-eslint/no-require-imports */
// JJL bước C, đợt 5, phần 5.1: sinh bộ tình huống việc nền PayOS để backend JJL phát lại
// (jjl-data-sync, api/tests/fixtures/pos_payos_job_scenarios.json): webhook PayOS (`payosWebhook`) và lịch kiểm mỗi phút
// (`reconcilePendingPayOSPayments`) của JPOS 2.0.15.
//
// Chạy chính code JPOS đã build (lib/) trên Firestore emulator, không bao giờ trên project thật. Khung như
// posPayosScenarios.emulator.js (đợt 3 phần B):
// - PayOS: client thật của getPayOS() (thư viện @payos/node, khóa giả), thay `fetch` bằng bản giả trả các phản hồi soạn
//   sẵn. Thân webhook ký bằng chính hàm ký của thư viện, với khóa giả. Không có gì ra mạng.
// - Lệnh ghi song song: SHADOW_BACKEND_URL là một địa chỉ `.invalid`, bắt ở `fetch`.
// - Giờ đóng băng, chỉ chạy khi chờ: lần chờ 250 ms của khóa kiểm PayOS, lần chờ giữa các lần thử của client PayOS.
// - Nguồn ngẫu nhiên thay bằng giá trị băm từ tên tình huống, ghi lại theo thứ tự dùng. `Math.random` cố định 0,4.
//
// Webhook: gọi thẳng hàm HTTP `payosWebhook(req, res)` với yêu cầu như Express đưa vào (thân JSON đã đọc), ghi lại mã HTTP,
// header, thân trả. Thân không đọc được thành JSON thì khung Cloud Functions trả 400 trước khi tới hàm, nên không có ở đây.
// Lịch kiểm: `reconcilePendingPayOSPayments.run({})`. Lịch xử lý 4 đơn cùng lúc, nên tình huống nhiều đơn soạn phản hồi
// PayOS theo mã PayOS (không theo lượt gọi), và xếp yêu cầu PayOS theo mã PayOS, lệnh ghi song song theo mã đơn (giữ thứ
// tự trong cùng một mã, một đơn). Các tình huống đó không có lượt chờ, nên giờ không đổi.
//
// Nền: trạng thái thật do các lần gọi `payosPayment` (tạo mã, mở theo dõi, hỏi trạng thái, hủy, tạo lại mã, xác nhận
// tay) hay do tình huống webhook trước để lại, cộng phần sửa.
//
//   npm run build && TZ=UTC FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 GCLOUD_PROJECT=demo-jjl-pos-payos-jobs \
//     POS_PAYOS_JOB_SCENARIOS_OUT=<file> node --test test/posPayosJobScenarios.emulator.js
//
// Dữ liệu đều là dữ liệu giả (email đuôi example.invalid, khóa PayOS giả, tên và số tài khoản người trả giả).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const nodeCrypto = require("node:crypto");
const { execSync } = require("node:child_process");

const PROJECT = "demo-jjl-pos-payos-jobs";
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
// Khóa PayOS giả, như các bộ sinh trước. Địa chỉ ghi song song không bao giờ phân giải được.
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
const { payosWebhook } = require("../lib/payment/payosWebhook");
const { reconcilePendingPayOSPayments } = require("../lib/payment/payosReconciliation");
const payosService = require("../lib/services/payosService");
const invoiceToken = require("../lib/order/invoiceRequestToken");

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
const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

// ---------- Ghi lại một lần chạy ----------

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

// Khung gọi trực tiếp hàm bị thay: dòng 0 là "Error", 1 là callerFrame, 2 là hàm thay thế, 3 là nơi gọi.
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

// Chỉ thay lời gọi từ code JPOS (xét khung gọi trực tiếp), thư viện khác vẫn dùng bản thật.
nodeCrypto.randomUUID = function randomUUID(...args) {
  if (record.active) {
    const stack = callerFrame();
    if (/payosCheckLease\.js:/.test(stack)) return take("lease", uuidOf);
    if (/voucherRedemptionService\.js:/.test(stack)) return take("audit", uuidOf);
  }
  return real.randomUUID(...args);
};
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

/** Mã PayOS trong đường dẫn `/v2/payment-requests/{mã PayOS hoặc paymentLinkId}[/cancel]`; tạo mã thì null. */
function orderCodeOf(request) {
  const segment = new URL(request.url).pathname.split("/")[3];
  if (segment === undefined) return null;
  const id = decodeURIComponent(segment);
  const code = Number(id.startsWith("plink-") ? id.slice("plink-".length) : id);
  return Number.isSafeInteger(code) ? code : null;
}

// PayOS giả. Phản hồi soạn sẵn là một mảng (dùng lần lượt), hay một đối tượng theo mã PayOS (lịch kiểm nhiều đơn: các
// đơn chạy cùng lúc). Mỗi phản hồi là một giá trị, hoặc một hàm nhận yêu cầu.
async function payosFetch(input, init) {
  const timeout = signalTimeouts.get(init.signal);
  const request = {
    method: init.method,
    url: String(input),
    headers: { ...init.headers },
    body: init.body ?? null,
    timeout: timeout ? timeout.ms : null,
  };
  const orderCode = orderCodeOf(request);
  const queue = Array.isArray(record.steps) ? record.steps : record.steps[orderCode];
  const step = queue?.shift();
  if (!step) {
    record.problems.push(`PayOS bị gọi quá số phản hồi đã soạn: ${request.method} ${request.url}`);
    throw new Error("bo-sinh: het phan hoi PayOS");
  }
  const reply = typeof step === "function" ? await step(request) : step;
  record.payos.push({ ...request, order_code: orderCode, reply });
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
// Như posPayosScenarios.emulator.js: {"$timestamp": ISO} là Timestamp; {"$double": "NaN" | "Infinity" | "-Infinity" |
// "-0"} là số thực JSON không ghi được.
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
      ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => compareText(left, right)))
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
  return Object.fromEntries(Object.entries(documents).sort(([left], [right]) => compareText(left, right)));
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

/** Kết quả như khung callable trả cho app (chỉ để kiểm các lần gọi dựng nền). */
async function invoke(data, uid) {
  const request = { data, auth: { uid, token: { uid } }, rawRequest: {}, acceptsStreaming: false };
  try {
    return { result: encode(await payosPayment.run(request)) };
  } catch (error) {
    if (error instanceof HttpsError) return { error: { status: error.httpErrorCode.canonicalName, message: error.message } };
    return { error: { status: "INTERNAL", message: String(error) } };
  }
}

/**
 * Gửi một yêu cầu tới `payosWebhook` như Express đưa vào: thân JSON đã đọc (không có thân thì `{}`), `res` có `set`,
 * `status`, `json` và `on` (khung `onRequest` gắn chờ sự kiện "finish"). Trả mã HTTP, header đã đặt, thân trả.
 */
async function deliver({ method, body }) {
  const reply = { status: 200, headers: {}, body: null };
  const response = {
    set(name, value) {
      reply.headers[String(name).toLowerCase()] = String(value);
      return response;
    },
    status(code) {
      reply.status = code;
      return response;
    },
    json(value) {
      reply.body = clone(value);
      return response;
    },
    on() {
      return response;
    },
  };
  const request = {
    method,
    headers: { "content-type": "application/json" },
    body: body === null ? {} : JSON.parse(body),
    rawBody: Buffer.from(body ?? "", "utf8"),
  };
  await payosWebhook(request, response);
  return reply;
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

/** Thân kết quả thành công của API PayOS; chữ ký đúng tính bằng chính thư viện. */
async function signedBody(data) {
  const signature = await signer.createSignatureFromObj(data, CREDENTIALS.checksumKey);
  return JSON.stringify({ code: "00", desc: "success", data, signature });
}

const linkIdOf = (orderCode) => `plink-${orderCode}`;

/** Tạo mã thành công: trả đúng mã PayOS, số tiền, nội dung, hạn mà JPOS gửi. */
function created() {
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
    };
    return reply(200, await signedBody(data));
  };
}

/** Thông tin một mã (hỏi trạng thái, kết quả hủy). `amount` là số tiền của mã. */
function info(status, { amount = 15000, amountPaid, reason = null, ...extra } = {}) {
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
    return reply(200, await signedBody(data));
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
const TOO_MANY = failure(429, "429", "Too many requests", { "retry-after": "7" });

// ---------- Thân webhook ----------

/** Bỏ các khóa mang undefined: thân ký và thân gửi cùng một bộ khóa. */
function defined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

/** `data` của webhook khi khách trả xong một mã, như PayOS gửi (có tên, số tài khoản người trả, ở đây là giả). */
function paidData(orderCode, overrides = {}) {
  return defined({
    orderCode,
    amount: 15000,
    description: `Thanh toán QR đơn ${orderCode}`,
    accountNumber: "0000000000",
    reference: `FT26344${String(orderCode).slice(-6)}`,
    transactionDateTime: "2026-12-10 10:01:40",
    currency: "VND",
    paymentLinkId: linkIdOf(orderCode),
    code: "00",
    desc: "success",
    counterAccountBankId: "970422",
    counterAccountBankName: "NGAN HANG GIA",
    counterAccountName: "NGUYỄN VĂN GIẢ",
    counterAccountNumber: "0000000001",
    virtualAccountName: "",
    virtualAccountNumber: "",
    ...overrides,
  });
}

// Webhook mẫu PayOS gửi khi xác nhận URL webhook (confirm-webhook), theo tài liệu PayOS; chữ ký tính bằng khóa giả.
const PAYOS_SAMPLE = {
  orderCode: 123,
  amount: 3000,
  description: "VQRIO123",
  accountNumber: "12345678",
  reference: "TF230204212323",
  transactionDateTime: "2023-02-04 18:25:00",
  currency: "VND",
  paymentLinkId: "124c33293c43417ab7879e14c8d9eb18",
  code: "00",
  desc: "Thành công",
  counterAccountBankId: "",
  counterAccountBankName: "",
  counterAccountName: "",
  counterAccountNumber: "",
  virtualAccountName: "",
  virtualAccountNumber: "",
};

const signatureOf = (data) => signer.createSignatureFromObj(data, CREDENTIALS.checksumKey);

/** Thân webhook như PayOS gửi: phần ngoài (`code`, `desc`, `success`), `data` và chữ ký của `data`. */
async function signedHook(data, { code = "00", desc = "success", success = true, signature } = {}) {
  const value = signature === undefined ? await signatureOf(data) : signature;
  return JSON.stringify({ code, desc, success, data, signature: value });
}

// ---------- Dữ liệu mẫu (như posPayosScenarios.emulator.js) ----------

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

const LONG_NAME_HEAD = "Vé combo gia đình cuối tuần kèm nước và bắp rang ";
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

// Đơn. Đơn của trưởng ca (user-2) để xác nhận tay được.
const ORDER_FOOD = "ORD-1796871300000-QRF001";
const ORDER_VOUCHER = "ORD-1796871300000-QRV001";
const ORDER_LEAD = "ORD-1796871300000-QRL001";
const ORDER_SUPER = "ORD-1796871300000-QRS001";
const ORDER_COPY = "ORD-1796871300000-QRC001";
const orderPath = (id) => `pos_orders/${id}`;
const checkPath = (orderCode) => `pos_payment_checks/${orderCode}`;

// Giờ của các bước: tạo mã lúc NOW; mã hiện 5 phút, sống 15 phút. Xác nhận tay lúc T_SOON, hạn đối soát 5 phút sau đó.
const T_WATCH = NOW + 5 * SECOND_MS;
const T_SOON = NOW + MINUTE_MS;
const T_LINK_OVER = NOW + 16 * MINUTE_MS;
const T_SUPER_CONFIRM = T_LINK_OVER + MINUTE_MS;
const T_DUE = T_SOON + 5 * MINUTE_MS;
const T_DUE_PASSED = T_DUE + MINUTE_MS;

const line = (goodsId, quantity, quotedPrice) => ({ goodsId, quantity, quotedPrice });
const qrCart = (localOrderId, items, quotedTotalAmount, overrides = {}) => ({
  localOrderId, shopId: SHOP, warehouseId: WAREHOUSE, items, voucherCodes: [], quotedTotalAmount, ...overrides,
});
const foodCart = (localOrderId) => qrCart(localOrderId, [line("p-food", 1, 15000)], 15000);
const order = (localOrderId) => ({ localOrderId });

function docOf(baseName, documentPath) {
  const document = BASES[baseName][documentPath];
  if (!document) throw new Error(`Nền ${baseName} không có ${documentPath}`);
  return clone(document);
}

/** Phần sửa: đơn của nền `baseName`, sửa bằng `mutate`. */
function patched(baseName, id, mutate) {
  const doc = docOf(baseName, orderPath(id));
  mutate(doc);
  return { [orderPath(id)]: doc };
}

const codeOf = (baseName, id) => docOf(baseName, orderPath(id)).paymentDetails.currentOrderCode;
const currentAttempt = (doc) => doc.paymentDetails.attempts.find(
  (attempt) => attempt.orderCode === doc.paymentDetails.currentOrderCode,
);

// ---------- Chạy ----------

function documentsOf(baseName, set) {
  const documents = { ...BASES[baseName] };
  for (const [documentPath, data] of Object.entries(set)) {
    if (data === null) delete documents[documentPath];
    else documents[documentPath] = data;
  }
  return documents;
}

function copySteps(steps) {
  return Array.isArray(steps)
    ? [...steps]
    : Object.fromEntries(Object.entries(steps).map(([orderCode, list]) => [orderCode, [...list]]));
}

function leftover() {
  return Array.isArray(record.steps)
    ? record.steps.length
    : Object.values(record.steps).reduce((total, list) => total + list.length, 0);
}

function begin(seedName, steps, now) {
  Object.assign(record, {
    seed: seedName, steps: copySteps(steps), payos: [], sleeps: [], shadow: [], random: {}, problems: [],
  });
  timers.setTime(now);
  Math.random = () => 0.4;
  record.active = true;
}

function end() {
  record.active = false;
  Math.random = real.random;
}

/** Một lần gọi `payosPayment` để dựng nền; phải thành công. Trả Firestore sau lần gọi. */
async function setup(name, action, payload, options = {}) {
  await seed(documentsOf(options.base ?? "base", options.set ?? {}));
  begin(name, options.payos ?? [], options.now ?? NOW);
  let outcome;
  try {
    outcome = await invoke({ device_auth: deviceAuth(DEVICE), action, payload }, options.uid ?? "user-1");
  } finally {
    end();
  }
  assert.ok(outcome.result, `${name}: ${JSON.stringify(outcome)}`);
  assert.deepEqual(record.problems, [], name);
  assert.equal(leftover(), 0, `${name}: còn phản hồi PayOS chưa dùng`);
  return dump();
}

/** Các trạng thái thật để làm nền. Cùng tên, cùng giờ với nền của posPayosScenarios.emulator.js. */
async function buildStates() {
  BASES.food_created = await setup("setup_create_food", "create", foodCart(ORDER_FOOD), { payos: [created()] });
  BASES.qr_pending = await setup("setup_watch_food", "watch", order(ORDER_FOOD), { base: "food_created", now: T_WATCH });
  BASES.qr_paid_api = await setup("setup_status_paid", "status", order(ORDER_FOOD), {
    base: "qr_pending", now: T_SOON, payos: [info("PAID")],
  });
  BASES.qr_cancelled = await setup("setup_cancel_food", "cancel", order(ORDER_FOOD), {
    base: "qr_pending", now: T_SOON, payos: [info("PENDING"), cancelled()],
  });

  BASES.voucher_created = await setup("setup_create_vouchers", "create",
    qrCart(ORDER_VOUCHER, [line("p-food", 1, 15000), line("p-ticket", 1, 108000)], 108000, { voucherCodes: ["FREE0001X"] }),
    { payos: [created()] });
  BASES.qr_pending_vouchers = await setup("setup_watch_vouchers", "watch", order(ORDER_VOUCHER), {
    base: "voucher_created", now: T_WATCH,
  });

  BASES.lead_created = await setup("setup_create_lead", "create", foodCart(ORDER_LEAD), {
    uid: "user-2", payos: [created()],
  });
  BASES.qr_pending_lead = await setup("setup_watch_lead", "watch", order(ORDER_LEAD), {
    base: "lead_created", now: T_WATCH, uid: "user-2",
  });
  BASES.manual_confirmed = await setup("setup_manual_confirm", "manual-confirm", order(ORDER_LEAD), {
    base: "qr_pending_lead", now: T_SOON, uid: "user-2",
  });

  // Đơn có hai mã: mã đầu hết hạn, máy tạo mã mới (mã mới đang mở).
  BASES.super_created = await setup("setup_create_super", "create", foodCart(ORDER_SUPER), {
    uid: "user-2", payos: [created()],
  });
  BASES.super_pending = await setup("setup_watch_super", "watch", order(ORDER_SUPER), {
    base: "super_created", now: T_WATCH, uid: "user-2",
  });
  BASES.superseded = await setup("setup_recreate_super", "recreate", order(ORDER_SUPER), {
    base: "super_pending", now: T_LINK_OVER, uid: "user-2", payos: [info("EXPIRED"), created()],
  });
  BASES.superseded_confirmed = await setup("setup_manual_confirm_super", "manual-confirm", order(ORDER_SUPER), {
    base: "superseded", now: T_SUPER_CONFIRM, uid: "user-2",
  });
}

function hook(name, body, options = {}) {
  return {
    name,
    kind: "webhook",
    base: options.base ?? "qr_pending",
    set: options.set ?? {},
    now: iso(options.now ?? T_SOON),
    request: { method: options.method ?? "POST", body },
    payos: options.payos ?? [],
  };
}

function sweep(name, options = {}) {
  return {
    name,
    kind: "schedule",
    base: options.base ?? "manual_confirmed",
    set: options.set ?? {},
    now: iso(options.now ?? T_DUE_PASSED),
    payos: options.payos ?? [],
  };
}

async function runScenario(scenario) {
  await seed(documentsOf(scenario.base, scenario.set));
  const before = await dump();
  begin(scenario.name, scenario.payos, RealDate.parse(scenario.now));
  let expected = null;
  try {
    if (scenario.kind === "webhook") expected = await deliver(scenario.request);
    else await reconcilePendingPayOSPayments.run({});
  } finally {
    end();
  }
  const problems = [...record.problems];
  if (leftover() > 0) problems.push(`còn ${leftover()} phản hồi PayOS chưa dùng`);
  const byOrderCode = !Array.isArray(scenario.payos);
  if (byOrderCode) {
    if (record.sleeps.length > 0) problems.push("tình huống nhiều đơn không được có lượt chờ");
    record.payos.sort((left, right) => left.order_code - right.order_code);
    record.shadow.sort((left, right) => compareText(left.command.localOrderId, right.command.localOrderId));
  }
  const ended = iso(Date.now());
  const after = await dump();
  const entry = {
    name: scenario.name,
    kind: scenario.kind,
    base: scenario.base,
    set: clone(scenario.set),
    now: scenario.now,
    ...(scenario.kind === "webhook" ? { request: scenario.request } : {}),
    payos_by_order_code: byOrderCode,
    expected,
    writes: changes(before, after),
    payos: record.payos,
    sleeps: record.sleeps,
    shadow: record.shadow,
    random: record.random,
    ended,
  };
  return { entry, after, problems: problems.map((problem) => `${scenario.name}: ${problem}`) };
}

// ---------- Tình huống webhook ----------

async function webhookCases(run) {
  const add = (...args) => run(hook(...args));
  const food = codeOf("qr_pending", ORDER_FOOD);
  const foodData = paidData(food);
  const valid = await signedHook(foodData);
  const foodSignature = await signatureOf(foodData);
  const raw = (value) => JSON.stringify(value);

  // Phương thức.
  await add("method_get", null, { method: "GET" });
  await add("method_put", valid, { method: "PUT" });
  await add("method_options", null, { method: "OPTIONS" });

  // Thân, chữ ký (webhooks.verify).
  await add("body_empty_object", "{}");
  await add("body_array", "[]");
  await add("data_missing", raw({ code: "00", desc: "success", success: true, signature: foodSignature }));
  await add("data_null", raw({ code: "00", desc: "success", success: true, data: null, signature: foodSignature }));
  await add("data_empty_string", raw({ code: "00", desc: "success", success: true, data: "", signature: foodSignature }));
  await add("data_zero", raw({ code: "00", desc: "success", success: true, data: 0, signature: foodSignature }));
  await add("signature_missing", raw({ code: "00", desc: "success", success: true, data: foodData }));
  await add("signature_empty", await signedHook(foodData, { signature: "" }));
  await add("signature_null", await signedHook(foodData, { signature: null }));
  await add("signature_wrong", await signedHook(foodData, { signature: "0".repeat(64) }));
  await add("signature_uppercase", await signedHook(foodData, { signature: foodSignature.toUpperCase() }));
  await add("signature_number", await signedHook(foodData, { signature: 123 }));
  await add("signature_in_array", await signedHook(foodData, { signature: [foodSignature] }));
  await add("signature_of_other_key", await signedHook(foodData, {
    signature: nodeCrypto.createHmac("sha256", "khoa-khac").update("x").digest("hex"),
  }));
  await add("tampered_amount", raw({
    code: "00", desc: "success", success: true, data: { ...foodData, amount: 1 }, signature: foodSignature,
  }));
  await add("tampered_payer", raw({
    code: "00", desc: "success", success: true, data: { ...foodData, counterAccountName: "NGUOI KHAC" }, signature: foodSignature,
  }));
  await add("unsigned_extra_field", raw({
    code: "00", desc: "success", success: true, data: { ...foodData, note: "them" }, signature: foodSignature,
  }));
  // Dữ liệu lạ nhưng ký đúng: qua được bước kiểm chữ ký.
  await add("signed_data_string", await signedHook("abc"));
  await add("signed_data_number", await signedHook(5));
  await add("signed_data_true", await signedHook(true));
  await add("signed_data_array", await signedHook([{ code: "00", orderCode: food }]));
  await add("signed_nested_and_null_values", await signedHook(paidData(990001, {
    extra: [{ b: 2, a: "x" }, 3], nested: { z: 1, y: [1, 2] }, counterAccountBankName: null, virtualAccountName: "null",
    virtualAccountNumber: "undefined", emoji: "Quà 🍿",
  })));

  // `data.code` khác "00": nhận, không ghi.
  await add("code_01", await signedHook(paidData(food, { code: "01", desc: "fail" })));
  await add("code_missing", await signedHook(paidData(food, { code: undefined })));
  await add("code_number", await signedHook(paidData(food, { code: 0 })));
  // Phần ngoài không được ký và không được xét: chỉ `data.code`.
  await add("outer_code_01", await signedHook(foodData, { code: "01", desc: "fail", success: false }));

  // Dữ liệu sai: 400, không đọc Firestore.
  const invalid = [
    ["order_code_zero", { orderCode: 0 }], ["order_code_negative", { orderCode: -5 }],
    ["order_code_fraction", { orderCode: 1.5 }], ["order_code_string", { orderCode: String(food) }],
    ["order_code_unsafe", { orderCode: 2 ** 53 }], ["order_code_null", { orderCode: null }],
    ["order_code_missing", { orderCode: undefined }],
    ["amount_zero", { amount: 0 }], ["amount_negative", { amount: -15000 }], ["amount_fraction", { amount: 15000.5 }],
    ["amount_string", { amount: "15000" }], ["amount_unsafe", { amount: 2 ** 53 }], ["amount_missing", { amount: undefined }],
    ["currency_usd", { currency: "USD" }], ["currency_lower", { currency: "vnd" }], ["currency_null", { currency: null }],
    ["currency_missing", { currency: undefined }],
    ["link_empty", { paymentLinkId: "" }], ["link_number", { paymentLinkId: 123 }], ["link_null", { paymentLinkId: null }],
    ["link_missing", { paymentLinkId: undefined }],
  ];
  for (const [name, overrides] of invalid) await add(`invalid_${name}`, await signedHook(paidData(food, overrides)));
  // Dấu cách thì vẫn hợp lệ ở bước này; markPayOSPaymentPaid mới so với mã liên kết của lần thử.
  await add("link_space", await signedHook(paidData(food, { paymentLinkId: " " })));

  // Tìm đơn theo mã PayOS.
  await add("unknown_order", await signedHook(paidData(999999)));
  await add("payos_sample_123", await signedHook(PAYOS_SAMPLE, { desc: "success" }));
  await add("duplicate_orders", valid, {
    set: { [orderPath(ORDER_COPY)]: { ...docOf("qr_pending", orderPath(ORDER_FOOD)), localOrderId: ORDER_COPY } },
  });
  await add("code_only_in_list", await signedHook(paidData(777001)), {
    set: patched("qr_pending", ORDER_FOOD, (doc) => doc.payosOrderCodes.push(777001)),
  });
  await add("order_without_payment_details", valid, {
    set: patched("qr_pending", ORDER_FOOD, (doc) => delete doc.paymentDetails),
  });
  await add("order_code_as_double", valid, {
    set: patched("qr_pending", ORDER_FOOD, (doc) => {
      doc.payosOrderCodes = [{ $double: "-0" }, food + 0.5, food];
    }),
  });

  // Ghi đã trả.
  BASES.qr_paid_webhook = await add("paid", valid);
  await add("paid_minimal_data", await signedHook({
    orderCode: food, amount: 15000, currency: "VND", paymentLinkId: linkIdOf(food), code: "00",
  }));
  await add("paid_amount_mismatch", await signedHook(paidData(food, { amount: 14000 })));
  await add("paid_amount_more", await signedHook(paidData(food, { amount: 16000 })));
  await add("paid_link_mismatch", await signedHook(paidData(food, { paymentLinkId: "plink-khac" })));
  await add("repeat_after_paid", valid, { base: "qr_paid_webhook", now: T_SOON + MINUTE_MS });
  await add("after_api_check", valid, { base: "qr_paid_api" });
  await add("after_qr_cancelled", valid, { base: "qr_cancelled", now: T_SOON + MINUTE_MS });
  const lead = codeOf("manual_confirmed", ORDER_LEAD);
  BASES.manual_verified = await add("after_manual_confirm", await signedHook(paidData(lead)), {
    base: "manual_confirmed", now: T_SOON + MINUTE_MS,
  });
  await add("after_manual_confirm_repeat", await signedHook(paidData(lead)), {
    base: "manual_verified", now: T_SOON + 2 * MINUTE_MS,
  });
  const cancelledOrder = (doc) => Object.assign(doc, {
    status: "CANCELLED", syncStatus: "CANCELLED", cancelledAt: iso(T_SOON - 10 * SECOND_MS), cancelledBy: "user-1",
    updatedAt: iso(T_SOON - 10 * SECOND_MS),
  });
  BASES.late_paid = await add("cancelled_order", valid, { set: patched("qr_pending", ORDER_FOOD, cancelledOrder) });
  await add("cancelled_order_repeat", valid, { base: "late_paid", now: T_SOON + MINUTE_MS });
  await add("sync_cancelled_draft", valid, {
    set: patched("qr_pending", ORDER_FOOD, (doc) => Object.assign(doc, { syncStatus: "CANCELLED" })),
  });
  await add("cancelled_order_amount_mismatch", await signedHook(paidData(food, { amount: 1 })), {
    set: patched("qr_pending", ORDER_FOOD, cancelledOrder),
  });
  const voucherOrder = codeOf("qr_pending_vouchers", ORDER_VOUCHER);
  const voucherHook = await signedHook(paidData(voucherOrder, { amount: 108000 }));
  await add("vouchers", voucherHook, { base: "qr_pending_vouchers" });
  await add("vouchers_campaign_ended", voucherHook, {
    base: "qr_pending_vouchers",
    set: { "marketing_voucher_campaigns/camp-free": campaign({ status: "ENDED" }) },
  });
  await add("vouchers_code_deleted", voucherHook, {
    base: "qr_pending_vouchers",
    set: {
      "marketing_voucher_codes/FREE0001X": {
        ...docOf("qr_pending_vouchers", "marketing_voucher_codes/FREE0001X"), is_deleted: true,
      },
    },
  });

  // Mã cũ được trả khi đơn đã có mã mới đang mở: ghi đã trả, rồi hủy mã mới (5 giây, không thử lại).
  const superDoc = docOf("superseded", orderPath(ORDER_SUPER));
  const superOld = superDoc.paymentDetails.attempts[0].orderCode;
  const superNew = superDoc.paymentDetails.currentOrderCode;
  assert.notEqual(superOld, superNew);
  const oldHook = await signedHook(paidData(superOld));
  const onSuper = (overrides = {}) => ({ base: "superseded", now: T_LINK_OVER + 30 * SECOND_MS, ...overrides });
  await add("superseded_cancel_new", oldHook, onSuper({ payos: [cancelled()] }));
  BASES.superseded_cancel_failed = await add("superseded_cancel_500", oldHook, onSuper({ payos: [SERVER_ERROR] }));
  await add("superseded_retry_after_500", oldHook, {
    base: "superseded_cancel_failed", now: T_LINK_OVER + MINUTE_MS, payos: [cancelled()],
  });
  await add("superseded_cancel_404", oldHook, onSuper({ payos: [NOT_FOUND] }));
  await add("superseded_cancel_429", oldHook, onSuper({ payos: [TOO_MANY] }));
  await add("superseded_cancel_timeout", oldHook, onSuper({ payos: [TIMEOUT] }));
  await add("superseded_cancel_network", oldHook, onSuper({ payos: [NETWORK] }));
  await add("superseded_cancel_still_pending", oldHook, onSuper({ payos: [info("PENDING")] }));
  await add("superseded_cancel_expired", oldHook, onSuper({ payos: [info("EXPIRED")] }));
  await add("superseded_new_paid_too", oldHook, onSuper({ payos: [info("PAID")] }));
  await add("superseded_new_paid_other_amount", oldHook, onSuper({ payos: [info("PAID", { amountPaid: 14000 })] }));
  await add("superseded_pay_new", await signedHook(paidData(superNew)), onSuper());
  await add("superseded_confirmed_pay_old", oldHook, {
    base: "superseded_confirmed", now: T_SUPER_CONFIRM + MINUTE_MS, payos: [cancelled()],
  });
  // Các điều kiện chặn của cancelSupersededPayOSAttempt (thêm sau lượt kiểm ngược 21/12).
  // Đơn bị hủy ngoài app (ví dụ từ JPULSE) trong khi mã mới còn mở: ghi tiền trả muộn, không hủy mã mới.
  await add("superseded_order_cancelled_elsewhere", oldHook, onSuper({
    set: patched("superseded", ORDER_SUPER, (doc) => Object.assign(doc, {
      status: "CANCELLED", syncStatus: "CANCELLED", cancelledAt: iso(T_LINK_OVER + 10 * SECOND_MS),
      cancelledBy: "user-1", updatedAt: iso(T_LINK_OVER + 10 * SECOND_MS),
    })),
  }));
  // Mã mới ở trạng thái FAILED của payOS: không còn mở, cũng không phải đã hủy hay hết hạn.
  await add("superseded_new_failed", oldHook, onSuper({
    set: patched("superseded", ORDER_SUPER, (doc) => {
      currentAttempt(doc).status = "FAILED";
    }),
  }));
  // `currentOrderCode` trỏ tới mã không có trong danh sách: không có mã hiện tại để hủy.
  await add("superseded_current_missing", oldHook, onSuper({
    set: patched("superseded", ORDER_SUPER, (doc) => {
      doc.paymentDetails.currentOrderCode = 1;
    }),
  }));
}

// ---------- Tình huống lịch kiểm ----------

/** Bản chép của đơn xác nhận tay, mang mã PayOS khác, không có mã theo dõi (để các đơn chạy cùng lúc không ghi chung). */
function confirmedCopy(id, orderCode, mutate = () => {}) {
  const doc = docOf("manual_confirmed", orderPath(ORDER_LEAD));
  doc.localOrderId = id;
  doc.payosOrderCodes = [orderCode];
  doc.paymentDetails.currentOrderCode = orderCode;
  Object.assign(doc.paymentDetails.attempts[0], { orderCode, paymentLinkId: linkIdOf(orderCode) });
  delete doc.paymentWatchId;
  mutate(doc);
  return { [orderPath(id)]: doc };
}

async function scheduleCases(run) {
  const add = (...args) => run(sweep(...args));
  const lead = codeOf("manual_confirmed", ORDER_LEAD);
  const leadDoc = docOf("manual_confirmed", orderPath(ORDER_LEAD));
  assert.equal(leadDoc.payosReconciliation.nextCheckAt, iso(T_DUE));
  const deadline = T_SOON + 24 * HOUR_MS;
  const onLead = (mutate) => ({ set: patched("manual_confirmed", ORDER_LEAD, mutate) });
  const at = T_DUE_PASSED;

  await add("schedule_no_orders", { base: "base" });
  await add("schedule_not_due_yet", { now: T_DUE - SECOND_MS });
  await add("schedule_due_exactly", { now: T_DUE, payos: [info("PENDING")] });
  await add("schedule_paid", { payos: [info("PAID")] });
  await add("schedule_pending", { payos: [info("PENDING")] });
  await add("schedule_payos_500", { payos: [SERVER_ERROR] });
  await add("schedule_payos_429", { payos: [TOO_MANY] });
  await add("schedule_payos_timeout", { payos: [TIMEOUT] });
  await add("schedule_payos_network", { payos: [NETWORK] });
  await add("schedule_payos_404", { payos: [NOT_FOUND] });
  await add("schedule_paid_other_amount", { payos: [info("PAID", { amountPaid: 14000 })] });
  await add("schedule_cancelled_on_payos", { payos: [info("CANCELLED")] });
  await add("schedule_hour_after_due", { now: T_DUE + 61 * MINUTE_MS, payos: [info("PENDING")] });
  await add("schedule_near_deadline", { now: deadline - 2 * SECOND_MS, payos: [info("PENDING")] });
  await add("schedule_after_deadline", { now: deadline + MINUTE_MS });
  await add("schedule_after_deadline_stored_payment", {
    now: deadline + MINUTE_MS,
    ...onLead((doc) => Object.assign(currentAttempt(doc), {
      status: "PAID", paidAmount: 15000, paidAt: iso(T_SOON), confirmationSource: "API_CHECK", reference: "FT-GIA-1",
    })),
  });
  await add("schedule_stored_payment", onLead((doc) => Object.assign(currentAttempt(doc), {
    status: "PAID", paidAmount: 15000, paidAt: iso(T_SOON), confirmationSource: "WEBHOOK",
    transactionDateTime: "2026-12-10 10:01:40",
  })));
  await add("schedule_stored_payment_wrong_amount", {
    payos: [info("PENDING")],
    ...onLead((doc) => Object.assign(currentAttempt(doc), {
      status: "PAID", paidAmount: 14000, paidAt: iso(T_SOON), confirmationSource: "API_CHECK",
    })),
  });
  await add("schedule_clear_verified", onLead((doc) => Object.assign(doc, { paymentVerificationStatus: "VERIFIED" })));
  await add("schedule_clear_cancelled", onLead((doc) => Object.assign(doc, {
    status: "CANCELLED", syncStatus: "CANCELLED", cancelledAt: iso(T_DUE), paymentStatus: "REFUNDED",
  })));
  await add("schedule_clear_without_updated_at", onLead((doc) => {
    doc.paymentVerificationStatus = "VERIFIED";
    delete doc.updatedAt;
  }));
  await add("schedule_next_check_number", onLead((doc) => {
    doc.payosReconciliation.nextCheckAt = T_DUE;
  }));
  await add("schedule_next_check_timestamp", onLead((doc) => {
    doc.payosReconciliation.nextCheckAt = { $timestamp: iso(T_DUE) };
  }));
  await add("schedule_next_check_null", onLead((doc) => {
    doc.payosReconciliation.nextCheckAt = null;
  }));
  await add("schedule_lease_busy", {
    payos: [],
    set: { [checkPath(lead)]: { leaseId: "lease-may-khac", leaseUntil: at + MINUTE_MS, nextAllowedAt: at + MINUTE_MS } },
  });
  await add("schedule_lease_backoff", {
    set: { [checkPath(lead)]: { leaseId: null, leaseUntil: 0, backoffUntil: at + 3 * SECOND_MS, completedAt: at - MINUTE_MS } },
  });
  await add("schedule_lease_fresh", {
    set: { [checkPath(lead)]: { leaseId: null, leaseUntil: 0, completedAt: at + 1, backoffUntil: 0 } },
  });
  await add("schedule_two_attempts", {
    base: "superseded_confirmed", now: T_SUPER_CONFIRM + 6 * MINUTE_MS, payos: [info("PENDING"), info("PAID")],
  });

  // Nhiều đơn tới hạn: chỉ 12 đơn có giờ hẹn sớm nhất (cùng giờ thì theo mã đơn), 4 đơn cùng lúc.
  const many = {};
  const manyReplies = { [lead]: [info("PENDING")] };
  const MANY_BASE_CODE = 880000;
  for (let index = 1; index <= 14; index += 1) {
    const id = `ORD-1796871300000-MNY${String(index).padStart(3, "0")}`;
    const orderCode = MANY_BASE_CODE + index;
    // Đơn 11 và 12 cùng giờ hẹn: đơn 11 là đơn thứ 12, đơn 12 ở lại.
    const nextCheck = iso(T_DUE + Math.min(index, 11) * SECOND_MS);
    Object.assign(many, confirmedCopy(id, orderCode, (doc) => {
      doc.payosReconciliation.nextCheckAt = nextCheck;
    }));
    if (index <= 11) manyReplies[orderCode] = [index % 2 === 1 ? info("PAID") : info("PENDING")];
  }
  await add("schedule_many_orders", { now: T_DUE + MINUTE_MS, set: many, payos: manyReplies });

  // Một lượt có đủ loại đơn: trả rồi, chưa trả, PayOS lỗi, không còn cần đối soát, đã có bằng chứng trả.
  const mixed = {
    ...confirmedCopy("ORD-1796871300000-MIX001", 870001),
    ...confirmedCopy("ORD-1796871300000-MIX002", 870002),
    ...confirmedCopy("ORD-1796871300000-MIX003", 870003, (doc) => {
      doc.paymentVerificationStatus = "VERIFIED";
    }),
    ...confirmedCopy("ORD-1796871300000-MIX004", 870004, (doc) => {
      Object.assign(doc.paymentDetails.attempts[0], {
        status: "PAID", paidAmount: 15000, paidAt: iso(T_SOON), confirmationSource: "API_CHECK",
      });
    }),
    ...confirmedCopy("ORD-1796871300000-MIX005", 870005),
  };
  await add("schedule_mixed", {
    set: mixed,
    payos: {
      [lead]: [info("PAID")], 870001: [info("PAID")], 870002: [SERVER_ERROR], 870005: [info("PENDING")],
    },
  });
}

function jposCommit() {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

test("sinh bộ tình huống việc nền PayOS qua backend JJL", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  timers = t.mock.timers;
  const calls = [];
  const names = new Set();
  const problems = [];
  const run = async (scenario) => {
    if (names.has(scenario.name)) throw new Error(`Trùng tên tình huống ${scenario.name}`);
    names.add(scenario.name);
    const { entry, after, problems: found } = await runScenario(scenario);
    calls.push(entry);
    problems.push(...found);
    return after;
  };
  await buildStates();
  await webhookCases(run);
  await scheduleCases(run);
  timers.setTime(NOW);
  if (process.env.POS_PAYOS_JOB_SCENARIOS_DEBUG) {
    fs.writeFileSync(process.env.POS_PAYOS_JOB_SCENARIOS_DEBUG, `${JSON.stringify(calls.map((entry) => ({
      name: entry.name, expected: entry.expected, payos: entry.payos.map((item) => `${item.method} ${item.url} ${item.reply.kind}`),
      sleeps: entry.sleeps.length, shadow: entry.shadow.map((item) => `${item.command.localOrderId}:${item.command.operation}`),
      writes: Object.keys(entry.writes), random: Object.fromEntries(Object.entries(entry.random).map(([key, list]) => [key, list.length])),
    })), null, 1)}\n`, "utf8");
  }
  assert.deepEqual(problems, [], "phản hồi PayOS soạn sẵn không khớp số lần JPOS gọi");
  const byName = Object.fromEntries(calls.map((entry) => [entry.name, entry]));
  const operations = (name) => byName[name].shadow.map((item) => item.command.operation);
  const status = (name) => byName[name].expected.status;

  // Vài điểm chắc chắn, để biết bộ sinh chạy đúng đường.
  assert.equal(status("method_get"), 405);
  assert.equal(byName.method_get.expected.headers.allow, "POST");
  for (const name of ["body_empty_object", "data_missing", "signature_wrong", "tampered_amount", "invalid_currency_usd"]) {
    assert.equal(status(name), 400, name);
    assert.deepEqual(byName[name].writes, {}, name);
  }
  assert.deepEqual(byName.code_01.expected, { status: 200, headers: {}, body: { success: true } });
  assert.equal(status("unknown_order"), 200);
  assert.equal(status("payos_sample_123"), 200);
  assert.equal(status("duplicate_orders"), 500);
  assert.equal(status("code_only_in_list"), 400);
  assert.equal(status("paid"), 200);
  const paidOrder = byName.paid.writes[orderPath(ORDER_FOOD)];
  assert.equal(paidOrder.status, "LOCAL_PAID");
  assert.equal(currentAttempt(paidOrder).confirmationSource, "WEBHOOK");
  assert.equal(currentAttempt(paidOrder).webhookReceivedAt, iso(T_SOON));
  assert.deepEqual(operations("paid"), ["payos-paid"]);
  assert.deepEqual(byName.repeat_after_paid.writes, {});
  assert.equal(status("paid_amount_mismatch"), 400);
  assert.equal(byName.cancelled_order.writes[orderPath(ORDER_FOOD)].paymentDetails.attempts[0].latePaymentAfterCancellation, true);
  assert.deepEqual(byName.cancelled_order_repeat.writes, {});
  assert.ok(Object.keys(byName.vouchers.writes).some((documentPath) => documentPath.startsWith("pos_voucher_redemptions/")));
  assert.deepEqual(operations("superseded_cancel_new"), ["payos-paid", "payos-status"]);
  assert.equal(byName.superseded_cancel_new.payos[0].timeout, 5000);
  assert.equal(status("superseded_cancel_500"), 500);
  assert.deepEqual(operations("superseded_cancel_500"), ["payos-paid"]);
  assert.equal(status("superseded_retry_after_500"), 200);
  assert.deepEqual(byName.schedule_no_orders.writes, {});
  assert.deepEqual(byName.schedule_not_due_yet.writes, {});
  assert.deepEqual(operations("schedule_paid"), ["payos-paid"]);
  assert.equal(byName.schedule_paid.payos[0].timeout, 3000);
  assert.deepEqual(operations("schedule_pending"), ["payos-reconcile-retry"]);
  assert.deepEqual(operations("schedule_clear_verified"), ["payos-reconcile-clear"]);
  assert.equal(byName.schedule_clear_without_updated_at.shadow[0].command.previousUpdatedAt, null);
  assert.deepEqual(byName.schedule_next_check_number.writes, {});
  assert.equal(byName.schedule_lease_busy.sleeps.length, 36);
  assert.deepEqual(byName.schedule_after_deadline.payos, []);
  const processed = new Set(byName.schedule_many_orders.shadow.map((item) => item.command.localOrderId));
  assert.equal(processed.size, 12);
  assert.ok(processed.has("ORD-1796871300000-MNY011"));
  assert.ok(!processed.has("ORD-1796871300000-MNY012"));
  for (const entry of calls) {
    for (const item of entry.shadow) assert.equal(item.path, "payment", `${entry.name}: lệnh ${item.path}`);
  }

  const output = {
    source: {
      jpos_commit: jposCommit(),
      generator: "functions/test/posPayosJobScenarios.emulator.js",
      generated_at: iso(NOW),
      tz: process.env.TZ,
      payos_library: require("@payos/node/package.json").version,
    },
    payos: { credentials: CREDENTIALS, base_url: payos.baseURL, timeout: payos.timeout, max_retries: payos.maxRetries },
    shadow: { url: SHADOW_URL, store_tokens: JSON.parse(process.env.SHADOW_STORE_TOKENS) },
    bases: BASES,
    calls,
  };
  if (process.env.POS_PAYOS_JOB_SCENARIOS_OUT) {
    fs.writeFileSync(process.env.POS_PAYOS_JOB_SCENARIOS_OUT, `${JSON.stringify(output, null, 1)}\n`, "utf8");
  }
});
