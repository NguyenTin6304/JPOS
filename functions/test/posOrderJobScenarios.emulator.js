/* eslint-disable @typescript-eslint/no-require-imports */
// JJL bước C, đợt 5, phần 5.2: sinh bộ tình huống đơn hàng nền để backend JJL phát lại
// (jjl-data-sync, api/tests/fixtures/pos_order_job_scenarios.json). Chạy chính code JPOS 2.0.18 đã build (lib/):
// - trigger `onOrderLocalPaid`: ghi audit_logs, rồi đẩy đơn sang 鲸舰 (`synchronizeRemoteOrder`);
// - lịch `retryFailedOrderSyncs`: xếp lại đơn đẩy lỗi, gỡ đơn kẹt ở SYNCING;
// - trigger `onPosOrderSummaryChanged`: tóm tắt đơn `pos_order_summaries`;
// - `retryOrderSync` kèm `hkOrderNumber` của getPosAuthSession: liên kết mã đơn 鲸舰 thu ngân nhập.
//
// Trên Firestore emulator, không bao giờ trên project thật. Khung như posMemberWriteScenarios.emulator.js (đợt 4 phần 4.2):
// - 鲸舰 (HK): địa chỉ `.invalid`, mã ứng dụng và khóa giả; `fetch` giả trả lần lượt các phản hồi soạn sẵn (kết quả, từ
//   chối, mất kết nối, hết giờ). Tình huống `mock` chạy ở chế độ giả có sẵn của JPOS (HK_API_BASE_URL rỗng), khi đó JPOS
//   không gọi `fetch`.
// - Lệnh ghi song song: SHADOW_BACKEND_URL là một địa chỉ `.invalid`, `fetch` bắt thân lệnh và trả như backend đã nhận.
// - Giờ đóng băng, chỉ tiến khi tình huống cho (`nested.advance`). Mã lượt đồng bộ (`crypto.randomUUID` của
//   order/functions.js) băm từ tên tình huống, ghi lại theo thứ tự dùng.
// - Trigger gọi thẳng bằng `.run(event)`, với sự kiện dựng từ bản trước và bản sau của tình huống; lịch bằng `.run({})`.
// - Lúc gửi mỗi yêu cầu 鲸舰: chụp các trường Firestore đã đổi từ lần chụp trước và số lệnh ghi song song đã gửi. Rồi cho
//   "bên khác" ghi (`during`: đổi trường, xóa tài liệu), hay chạy một lượt khác (`nested`: lịch 5 phút sau khi đồng hồ
//   tiến, hay chính trigger lần nữa), như hai nơi cùng xử lý một đơn.
// - Lịch xếp lại các đơn cùng lúc (Promise.all): lệnh ghi song song của lượt lịch xếp theo mã đơn, giữ thứ tự trong
//   cùng một đơn.
// - Tình huống `chain`: sau lượt chính, chạy trigger đẩy đơn cho từng đơn vừa bị ghi, với bản trước và bản sau thật,
//   như Firestore gọi trigger sau lần ghi đó.
//
//   npm run build && TZ=UTC FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 GCLOUD_PROJECT=demo-jjl-pos-order-jobs \
//     POS_ORDER_JOB_SCENARIOS_OUT=<file> node --test test/posOrderJobScenarios.emulator.js
//
// Dữ liệu đều là dữ liệu giả: số điện thoại 09000000xx, email đuôi example.invalid.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const nodeCrypto = require("node:crypto");
const { execSync } = require("node:child_process");

const PROJECT = "demo-jjl-pos-order-jobs";
if (process.env.GCLOUD_PROJECT !== PROJECT || process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:8085") {
  throw new Error(`Chỉ chạy trên emulator 127.0.0.1:8085 với GCLOUD_PROJECT=${PROJECT}.`);
}
if (process.env.TZ !== "UTC") {
  throw new Error("Chạy với TZ=UTC: Cloud Functions chạy giờ UTC.");
}
const OWN_VARIABLES = [
  "HK_API_BASE_URL", "HK_API_APP_ID", "HK_API_KEY", "HK_API_VERSION", "HK_API_SHOP_ID", "SHADOW_BACKEND_URL",
  "SHADOW_DELIVERY", "SHADOW_STORE_TOKENS",
];
for (const name of OWN_VARIABLES) {
  if (process.env[name] !== undefined) {
    throw new Error(`Bỏ biến ${name}: bộ sinh tự đặt khóa giả, không gọi 鲸舰 hay backend thật.`);
  }
}

const WAREHOUSE = "wh-store-1";
const OTHER_WAREHOUSE = "wh-store-2";
// 鲸舰 giả: địa chỉ không bao giờ phân giải được, mã ứng dụng và khóa giả. HK_API_VERSION không đặt: ba lệnh của lượt đẩy
// đơn gửi phiên bản mặc định 11.7.1 của JPOS.
const HK = { baseUrl: "http://hk.jjl.invalid:8099", appId: "jjl-hk-app-id-gia", key: "jjl-hk-key-gia" };
process.env.HK_API_APP_ID = HK.appId;
process.env.HK_API_KEY = HK.key;
const SHADOW_URL = "http://shadow.jjl.invalid";
const SHADOW_PREFIX = `${SHADOW_URL}/shadow/pos-orders/`;
const STORE_TOKENS = { [WAREHOUSE]: "store-token-1", [OTHER_WAREHOUSE]: "store-token-2" };
process.env.SHADOW_BACKEND_URL = SHADOW_URL;
process.env.SHADOW_STORE_TOKENS = JSON.stringify(STORE_TOKENS);

const RealDate = Date;
const { FieldValue, Timestamp } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
// Hàm encode của khung callable (đổi undefined thành null). firebase-functions không xuất nó trong "exports", nên nạp
// theo đường dẫn file.
const { encode } = require(path.resolve(__dirname, "../node_modules/firebase-functions/lib/common/providers/https.js"));
const { db } = require("../lib/config/firebase");
const { getPosAuthSession } = require("../lib/auth/functions");
const { onOrderLocalPaid, retryFailedOrderSyncs } = require("../lib/order/functions");
const { onPosOrderSummaryChanged, buildPosOrderSummary, shouldApplyOrderSummary } = require("../lib/order/orderSummary");
const lifecycle = require("../lib/order/orderLifecycle");

const EMULATOR_DOCUMENTS =
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`;
const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;

// 10:00 ngày 28/12/2026 giờ Việt Nam.
const NOW = RealDate.UTC(2026, 11, 28, 3, 0, 0, 0);
const iso = (ms) => new RealDate(ms).toISOString();
const sha256 = (value) => nodeCrypto.createHash("sha256").update(value).digest("hex");
const clone = (value) => JSON.parse(JSON.stringify(value));
const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

/** Bỏ các khóa trong `keys` khỏi bản sao của `value` (trường thiếu hẳn, khác với null). */
function without(value, ...keys) {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

/** Bỏ các trường mang undefined (ghi `{ x: undefined }` trong tình huống là trường thiếu hẳn). */
function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

// ---------- Ghi lại một lần chạy ----------

const record = {
  active: false, seed: "", steps: [], hk: [], shadow: [], random: {}, problems: [], last: {}, event: null,
};
const real = {
  fetch: globalThis.fetch, randomUUID: nodeCrypto.randomUUID, webRandomUUID: globalThis.crypto.randomUUID.bind(globalThis.crypto),
};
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

// Mã lượt đồng bộ: `crypto.randomUUID()` (biến toàn cục) trong order/functions.ts. Lời gọi khác từ code JPOS là lạ.
globalThis.crypto.randomUUID = function randomUUID() {
  if (record.active) {
    const stack = callerFrame();
    if (/[\\/]order[\\/]functions\.js:/.test(stack)) return take("operation", uuidOf);
    if (/[\\/]lib[\\/]/.test(stack)) record.problems.push(`crypto.randomUUID lạ: ${stack.trim()}`);
  }
  return real.webRandomUUID();
};
nodeCrypto.randomUUID = function randomUUID(...args) {
  if (record.active && /[\\/]lib[\\/]/.test(callerFrame())) record.problems.push(`randomUUID lạ: ${callerFrame().trim()}`);
  return real.randomUUID(...args);
};

// Thời gian chờ đặt cho mỗi lần gửi (AbortSignal.timeout): ghi lại; tín hiệu chỉ hủy khi tình huống cho hết giờ.
const signalTimeouts = new WeakMap();
AbortSignal.timeout = function timeout(ms) {
  const controller = new AbortController();
  signalTimeouts.set(controller.signal, { ms, controller });
  return controller.signal;
};

const timeoutError = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

// Lệnh ghi song song: bắt thân lệnh, trả như backend đã nhận. 鲸舰 giả: phản hồi lấy lần lượt trong danh sách của tình
// huống. Lỗi ném ra ở đây bị code JPOS bắt, nên chỗ sai của bộ sinh ghi vào `problems`.
globalThis.fetch = async function fetch(input, init) {
  const url = String(input);
  if (url.startsWith(SHADOW_URL)) {
    if (!record.active || !url.startsWith(SHADOW_PREFIX) || init.method !== "POST") {
      record.problems.push(`lệnh ghi song song lạ: ${init?.method ?? "GET"} ${url}`);
      throw new Error("bo-sinh: lenh ghi song song la");
    }
    record.shadow.push({ path: url.slice(SHADOW_PREFIX.length), command: JSON.parse(init.body) });
    return new Response(JSON.stringify({ result: "applied", reason: null }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (!record.active) return real.fetch(input, init);
  if (!url.startsWith(`${HK.baseUrl}/`)) {
    record.problems.push(`fetch lạ: ${init?.method ?? "GET"} ${url}`);
    throw new Error("bo-sinh: fetch la");
  }
  const timeout = signalTimeouts.get(init.signal);
  const envelope = JSON.parse(init.body);
  const reply = record.steps.shift();
  if (!reply) {
    record.problems.push(`鲸舰 bị gọi quá số phản hồi đã soạn: ${envelope.action} ${envelope.body}`);
    throw new Error("bo-sinh: het phan hoi");
  }
  const step = {
    method: init.method, url, headers: { ...init.headers }, body: init.body, timeout: timeout ? timeout.ms : null, reply,
  };
  record.hk.push(step);
  // Firestore lúc JPOS gửi: các trường đã đổi so với lần chụp trước (đầu lượt, hay lần gửi trước), và số lệnh ghi song
  // song đã gửi. Rồi một bên khác ghi, hay một lượt khác chạy (nếu tình huống cho), như lúc JPOS đang chờ 鲸舰.
  step.shadow_sent = record.shadow.length;
  const now = await dump();
  step.seen = fieldChanges(record.last, now);
  record.last = now;
  if (reply.during) {
    await applyDuring(reply.during);
    record.last = await dump();
  }
  if (reply.nested) {
    await runNested(reply.nested);
    record.last = await dump();
  }
  if (reply.kind === "network") throw new TypeError("fetch failed");
  if (reply.kind === "timeout") {
    timeout.controller.abort(timeoutError());
    throw init.signal.reason;
  }
  return new Response(reply.body, { status: reply.status, statusText: reply.statusText, headers: reply.headers });
};

/** Lượt khác chạy lúc JPOS đang chờ 鲸舰: đồng hồ tiến `advance` mili giây, rồi chạy lịch 5 phút hay chính trigger. */
async function runNested(nested) {
  if (nested.advance) advance(nested.advance);
  if (nested.run === "schedule") {
    const start = record.shadow.length;
    await retryFailedOrderSyncs.run({});
    sortShadowFrom(start);
  } else if (nested.run === "trigger") {
    await onOrderLocalPaid.run(eventOf(record.event));
  } else {
    record.problems.push(`lượt khác lạ: ${JSON.stringify(nested)}`);
  }
}

/** Lệnh của lượt lịch (Promise.all): xếp theo mã đơn, giữ thứ tự trong cùng một đơn. */
function sortShadowFrom(start) {
  const part = record.shadow.splice(start);
  part.sort((left, right) => compareText(left.command.localOrderId, right.command.localOrderId));
  record.shadow.push(...part);
}

// ---------- Giá trị Firestore trong bộ tình huống ----------
// JSON thường cho chuỗi, số, true/false, null, mảng, map. Thẻ: {"$timestamp": ISO} là Timestamp. Như thư viện Node, số
// nguyên an toàn là integerValue, số khác là doubleValue.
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
      ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => compareText(left, right)))
      : item);
}

async function seed(documents) {
  const response = await real.fetch(EMULATOR_DOCUMENTS, { method: "DELETE" });
  assert.equal(response.ok, true, "xóa dữ liệu emulator");
  const entries = Object.entries(documents);
  for (let index = 0; index < entries.length; index += 400) {
    const batch = db.batch();
    for (const [documentPath, data] of entries.slice(index, index + 400)) batch.set(db.doc(documentPath), toFirestore(data));
    await batch.commit();
  }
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

/** Trường đã đổi của từng tài liệu: tài liệu mới thì cả tài liệu, tài liệu bị xóa là null, trường bị xóa là
 * {"$undefined": true}. */
function fieldChanges(before, after) {
  const written = {};
  for (const [documentPath, data] of Object.entries(after)) {
    const old = before[documentPath];
    if (old === undefined) {
      written[documentPath] = data;
      continue;
    }
    const fields = {};
    for (const [key, value] of Object.entries(data)) {
      if (!(key in old) || canonical(old[key]) !== canonical(value)) fields[key] = value;
    }
    for (const key of Object.keys(old)) {
      if (!(key in data)) fields[key] = { $undefined: true };
    }
    if (Object.keys(fields).length > 0) written[documentPath] = fields;
  }
  for (const documentPath of Object.keys(before)) {
    if (!(documentPath in after)) written[documentPath] = null;
  }
  return written;
}

/** Một bên khác ghi Firestore lúc JPOS chờ 鲸舰: null là xóa tài liệu, trường {"$undefined": true} là xóa trường. */
async function applyDuring(during) {
  for (const [documentPath, fields] of Object.entries(during)) {
    if (fields === null) {
      await db.doc(documentPath).delete();
      continue;
    }
    await db.doc(documentPath).update(Object.fromEntries(Object.entries(fields).map(([key, value]) => [
      key, value && typeof value === "object" && value.$undefined === true ? FieldValue.delete() : toFirestore(value),
    ])));
  }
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

/** Trigger hay lịch ném lỗi: Cloud Functions ghi log và bỏ lượt đó (không thử lại). Ghi tên lớp lỗi. */
function thrown(error) {
  return { error: { type: error?.constructor?.name ?? typeof error, message: String(error?.message ?? error) } };
}

/** Kết quả hay lỗi của một hàm thuần: tên lớp lỗi, và câu báo với lỗi do chính JPOS ném. */
function pure(work) {
  try {
    return { result: toFixture(work()) };
  } catch (error) {
    const type = error?.constructor?.name ?? typeof error;
    return { error: type === "TypeError" ? { type } : { type, message: error.message } };
  }
}

async function invoke(data, uid) {
  const request = { data, auth: uid ? { uid, token: { uid } } : undefined, rawRequest: {}, acceptsStreaming: false };
  try {
    return { result: clone(encode(await getPosAuthSession.run(request))) };
  } catch (error) {
    return errorOutcome(error);
  }
}

/** Ảnh chụp tài liệu như trigger nhận: chỉ `exists` và `data()` (code JPOS chỉ dùng hai thứ này). */
const snapshotOf = (data) => (data === null
  ? { exists: false, data: () => undefined }
  : { exists: true, data: () => toFirestore(clone(data)) });
const eventOf = (event) => ({
  data: { before: snapshotOf(event.before), after: snapshotOf(event.after) },
  params: { orderId: event.orderId },
});

async function runTrigger(trigger, event) {
  try {
    await trigger.run(eventOf(event));
    return { result: null };
  } catch (error) {
    return thrown(error);
  }
}

// ---------- 鲸舰 giả ----------

const reply = (status, body, statusText = "", headers = { "content-type": "application/json" }) =>
  ({ kind: "response", status, statusText, headers, body });
const NETWORK = { kind: "network" };
const TIMEOUT = { kind: "timeout" };
/** Kết quả thành công; `extra` thêm hay thay trường ở ngoài `data` (msg, desc…). */
const ok = (data, extra = {}) => reply(200, JSON.stringify({ success: true, msg: "", code: 0, data, desc: "", ...extra }), "OK");
/** 鲸舰 từ chối: HTTP 200, `success: false`. */
const refused = (code, msg, extra = {}) =>
  reply(200, JSON.stringify({ success: false, msg, code, data: null, desc: "", ...extra }), "OK");
/** Câu trả lời viết tay (thiếu trường, sai kiểu). */
const raw = (body) => reply(200, JSON.stringify(body), "OK");
/** Thêm việc lúc JPOS đang chờ câu trả lời này. */
const meanwhile = (step, extra) => ({ ...step, ...extra });

const HK_ORDER = "HK-ORD-0001";
const created = (overrides = {}) => ok({
  orderNumber: HK_ORDER, totalAmount: 2000, discountAmount: 0, actualPayment: 2000, ...overrides,
});
const payStatus = (status, desc, overrides = {}) => ok({ orderNumber: HK_ORDER, payStatus: status, payStatusDesc: desc, ...overrides });
const UNPAID = payStatus(0, "待支付");
const PAYING = payStatus(1, "支付中");
const PAID = payStatus(2, "已支付");
const FAILED_PAYMENT = payStatus(3, "支付失败");
const payDone = () => ok({ orderNumber: HK_ORDER });
const NO_PAYMENT_RECORD = refused(2001, "Thông tin đặt hàng thanh toán không tồn tại");
/** Đơn chưa có mã 鲸舰: tạo đơn, trả, hỏi lại. */
const fresh = () => [created(), payDone(), PAID];

// ---------- Dữ liệu mẫu ----------

const SHOP = 101;
const DEVICE = "device-1";
const DEVICE_OTHER = "device-2";
const credentialOf = (deviceId) => `credential-of-${deviceId}`;
const deviceAuth = (deviceId = DEVICE) => ({ device_id: deviceId, device_credential: credentialOf(deviceId) });
const orderId = (number) => `ORD-1798426680000-JOB${String(number).padStart(3, "0")}`;
const orderPath = (id) => `pos_orders/${id}`;
const summaryPath = (id) => `pos_order_summaries/${id}`;
const auditPath = (id) => `audit_logs/${id}`;
const CREATED_AT = iso(NOW - 3 * MINUTE_MS);
const PAID_AT = iso(NOW - 2 * MINUTE_MS);
const RECONCILE = "Cần đối chiếu với HK và nhập mã đơn HK đã xác minh trước khi đồng bộ lại.";

function user(overrides = {}) {
  return {
    username: "Cashier.One", email: "cashier.one@example.invalid", full_name: "Thu Ngân Một", employee_id: "E001",
    status: "ACTIVE", is_deleted: false, workplace_facility_id: WAREHOUSE, mfa_enabled: false, ...overrides,
  };
}

function assignment(overrides = {}) {
  return {
    user_id: "user-1", warehouse_id: WAREHOUSE, role_id: "cashier", assigned_by: "admin-1", valid_from: "2026-11-01",
    valid_until: null, is_active: true, is_deleted: false, scope_origin: "DIRECT", ...overrides,
  };
}

function device(deviceId, overrides = {}) {
  return {
    name: `Quay ${deviceId}`, status: "ACTIVE", is_deleted: false, warehouse_id: WAREHOUSE,
    credential_hash: sha256(credentialOf(deviceId)), payment_latency_optimization_enabled: true, ...overrides,
  };
}

function baseState() {
  return {
    "users/user-1": user(),
    "users/user-2": user({ username: "viewer", email: "viewer@example.invalid", full_name: "Chỉ Đăng Nhập", employee_id: "E002" }),
    "roles/cashier": { is_deleted: false, permissions: { "pos.login": true, "pos.orders.retry_sync": true } },
    "roles/viewer": { is_deleted: false, permissions: { "pos.login": true } },
    "user_warehouse_roles/assign-1": assignment(),
    "user_warehouse_roles/assign-1b": assignment({ warehouse_id: OTHER_WAREHOUSE }),
    "user_warehouse_roles/assign-2": assignment({ user_id: "user-2", role_id: "viewer" }),
    [`warehouses/${WAREHOUSE}`]: {
      name: "Landmark Store", code: "LM81", type: "STORE", status: "ACTIVE", is_deleted: false, address: "Q1",
    },
    [`warehouses/${OTHER_WAREHOUSE}`]: { name: "Beta Store", code: "BT01", type: "STORE", status: "ACTIVE", is_deleted: false },
    [`pos_devices/${DEVICE}`]: device(DEVICE),
    [`pos_devices/${DEVICE_OTHER}`]: device(DEVICE_OTHER, { warehouse_id: OTHER_WAREHOUSE }),
  };
}

const BASES = { main: baseState() };

const ITEM = {
  goodsId: "p-ticket", goodsName: "Vé test", price: 2000, quantity: 1, unitPriceBeforeTax: 1852, taxRate: 8,
  taxAmount: 148, ticketsPerUnit: 1, luckyDrawTicketsPerUnit: 0,
};

/** Đơn tiền mặt vừa thanh toán, đúng dạng `checkoutOrder` của 2.0.15 ghi (chưa có `version`). */
function paidOrder(number = 1, overrides = {}) {
  return compact({
    localOrderId: orderId(number), hkOrderNumber: null, hkCreateAttempted: false,
    invoiceRequestToken: `token-job-${String(number).padStart(3, "0")}-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
    invoiceRequestCreatedAt: CREATED_AT, shopId: SHOP, warehouseId: WAREHOUSE, deviceId: DEVICE, createdBy: "user-1",
    operatorId: "E001", operatorFirebaseUid: "user-1", operatorName: "Thu Ngân Một", status: "LOCAL_PAID",
    sendSaleToHk: true, paymentMethod: "CASH", paymentMethodId: "CASH", paymentMethodName: "Tiền mặt",
    subtotalAmount: 2000, discountAmount: 0, totalAmount: 2000, items: [ITEM],
    sync: { retryCount: 0, lastError: null, syncedAt: null }, createdAt: CREATED_AT, updatedAt: PAID_AT,
    voucherCodes: [], vouchers: [], paymentStatus: "PAID", syncStatus: "PENDING", paidAt: PAID_AT, ...overrides,
  });
}

/** Bản nháp của đơn trên, như trước lần thanh toán. */
function draftOf(order) {
  return without({ ...order, status: "DRAFT", updatedAt: CREATED_AT }, "paidAt", "paymentStatus", "syncStatus");
}

/** Đơn đẩy lỗi một lần (chưa tạo được đơn 鲸舰). */
function failedOrder(number = 1, overrides = {}) {
  return paidOrder(number, {
    status: "SYNC_FAILED", syncStatus: "SYNC_FAILED", syncOperationId: "op-cu", version: 3,
    updatedAt: iso(NOW - 10 * MINUTE_MS), sync: { retryCount: 1, lastError: "fetch failed", syncedAt: null },
    ...overrides,
  });
}

/** Đơn lịch vừa xếp lại từ `failedOrder`: về LOCAL_PAID, giữ số lần thử. */
function queuedOrder(number = 1, overrides = {}) {
  return paidOrder(number, {
    syncOperationId: null, version: 4, updatedAt: iso(NOW - MINUTE_MS),
    sync: { retryCount: 1, lastError: "fetch failed", syncedAt: null }, ...overrides,
  });
}

/** Đơn đã tạo được đơn 鲸舰 ở lần trước, chưa trả xong. */
const NUMBERED = {
  hkOrderNumber: HK_ORDER, hkCreateAttempted: true, remoteActualPayment: 2000, remoteOrderId: null,
};

/** Đơn đang đẩy (SYNCING) từ lúc `updatedAt`. */
function syncingOrder(number = 1, overrides = {}) {
  return paidOrder(number, {
    status: "SYNCING", syncStatus: "SYNCING", syncOperationId: `op-cu-${number}`, hkCreateAttempted: true, version: 2,
    updatedAt: iso(NOW - 6 * MINUTE_MS), ...overrides,
  });
}

/** Đơn chờ thu ngân nhập mã đơn 鲸舰 (requireHkOrderReconciliation). */
function waitingOrder(number = 1, overrides = {}) {
  return paidOrder(number, {
    status: "SYNC_FAILED", syncStatus: "SYNC_FAILED", syncOperationId: null, hkCreateAttempted: true, version: 4,
    updatedAt: iso(NOW - 30 * MINUTE_MS),
    sync: { retryCount: 5, lastError: RECONCILE, syncedAt: null, requiresHkReconciliation: true }, ...overrides,
  });
}

// ---------- Tình huống ----------

/**
 * Trigger đẩy đơn. `after`: bản sau trong sự kiện (mặc định `paidOrder(number, order)`); `before`: bản trước (mặc định
 * bản nháp của `after`, null là tài liệu mới tạo); `current`: đơn đang có trên Firestore (mặc định đúng `after`, null là
 * đã bị xóa).
 */
function trigger(name, options = {}) {
  const number = options.number ?? 1;
  const after = options.after !== undefined ? options.after : paidOrder(number, options.order);
  const id = after?.localOrderId ?? orderId(number);
  const current = options.current === undefined ? after : options.current;
  return {
    name,
    kind: "trigger",
    base: "main",
    set: { ...(current === null ? {} : { [orderPath(id)]: current }), ...(options.set ?? {}) },
    now: iso(options.now ?? NOW),
    event: { orderId: id, before: options.before === undefined ? draftOf(after) : options.before, after },
    mock: options.mock ?? false,
    hk: options.hk ?? [],
  };
}

function schedule(name, orders, options = {}) {
  return {
    name,
    kind: "schedule",
    base: "main",
    set: Object.fromEntries(orders.map((order) => [orderPath(order.localOrderId), order])),
    now: iso(options.now ?? NOW),
    mock: options.mock ?? false,
    hk: options.hk ?? [],
    chain: options.chain ?? false,
  };
}

/** Trigger tóm tắt. `existing`: tóm tắt đang có (không có thì chưa có). */
function summary(name, after, options = {}) {
  const id = options.orderId ?? (after && typeof after.localOrderId === "string" ? after.localOrderId : orderId(1));
  return {
    name: `summary_${name}`,
    kind: "summary",
    base: "main",
    set: {
      ...(after === null ? {} : { [orderPath(id)]: after }),
      ...(options.existing === undefined ? {} : { [summaryPath(id)]: options.existing }),
    },
    now: iso(options.now ?? NOW),
    event: { orderId: id, before: options.before ?? null, after },
    mock: false,
    hk: [],
  };
}

/** `retryOrderSync` của getPosAuthSession (liên kết mã đơn 鲸舰 khi có `hkOrderNumber`). */
function retry(name, payload, options = {}) {
  return {
    name,
    kind: "callable",
    base: "main",
    set: options.set ?? { [orderPath(orderId(1))]: waitingOrder(1) },
    now: iso(options.now ?? NOW),
    uid: options.uid === undefined ? "user-1" : options.uid,
    data: { device_auth: deviceAuth(options.device), action: "retryOrderSync", payload },
    mock: options.mock ?? false,
    hk: options.hk ?? [],
    chain: options.chain ?? false,
  };
}

function triggerCases(add) {
  const id = orderId(1);
  // Đơn mới vừa thanh toán: tạo đơn 鲸舰, trả, hỏi lại; xong thì SYNC_SUCCESS.
  add(trigger("cash_new", { hk: fresh() }));
  add(trigger("qr_paid", {
    order: {
      paymentMethod: "QR_CODE", paymentMethodId: "QR_CODE", paymentMethodName: "Chuyển khoản",
      paymentVerificationStatus: "VERIFIED", paymentDetails: { provider: "PAYOS", orderCode: 179842668000 },
    },
    hk: fresh(),
  }));
  add(trigger("transfer_unverified", {
    order: {
      paymentMethod: "QR_CODE", paymentMethodId: "QR_CODE", paymentMethodName: "Chuyển khoản (chưa xác nhận)",
      paymentVerificationStatus: "UNVERIFIED",
    },
    hk: fresh(),
  }));
  add(trigger("member_order", {
    order: { uid: "uid-an", member: { uid: "uid-an", fullName: "Nguyễn Văn An", phone: "0900000011" } },
    hk: fresh(),
  }));
  add(trigger("items_quantities", {
    order: {
      items: [ITEM, { ...ITEM, goodsId: "p-food", goodsName: "Nước suối", quantity: 2 },
        { ...ITEM, goodsId: "p-ice", goodsName: "Đá", quantity: 1.5 }],
    },
    hk: fresh(),
  }));
  add(trigger("uid_empty", { order: { uid: "" }, hk: fresh() }));
  // `uid || ""`: uid sai kiểu mà không rỗng (số 0) cũng gửi chuỗi rỗng.
  add(trigger("uid_zero", { order: { uid: 0 }, hk: fresh() }));
  add(trigger("remote_order_id", { order: { remoteOrderId: "R-0001" }, hk: fresh() }));
  add(trigger("created_without_before", { before: null, hk: fresh() }));
  // Bản trước thiếu `status`: audit_logs ghi undefined nên ném lỗi, không đẩy đơn.
  add(trigger("before_without_status", { before: without(draftOf(paidOrder()), "status") }));
  add(trigger("before_other_status", { before: draftOf(paidOrder(1, { status: "SYNC_SUCCESS" })), hk: fresh() }));
  add(trigger("total_zero", { order: { subtotalAmount: 0, totalAmount: 0 }, hk: fresh() }));
  // paymentStatus lạ mà vẫn đồng bộ được (dữ liệu bản cũ): lúc giành đơn và lúc ghi lỗi đều giữ nguyên, không đổi
  // thành PAID.
  add(trigger("payment_status_pending_failed", {
    order: { paymentStatus: "PENDING" }, hk: [created(), refused(3001, "Lỗi trả tiền"), UNPAID],
  }));

  // Bộ lọc của trigger: không phải lần thanh toán thì không làm gì, kể cả audit_logs.
  add(trigger("package_order", { order: { orderKind: "MEMBER_PACKAGE" } }));
  add(trigger("standard_kind", { order: { orderKind: "STANDARD" }, hk: fresh() }));
  add(trigger("status_unchanged", { before: paidOrder() }));
  add(trigger("after_not_local_paid", { order: { status: "SYNC_FAILED" } }));
  add(trigger("after_deleted", { before: paidOrder(), after: null, current: null }));

  // Ghi audit_logs rồi mới giành đơn: đơn không đẩy được thì chỉ có audit_logs.
  add(trigger("send_sale_false", { order: { sendSaleToHk: false, syncStatus: "SKIPPED" } }));
  add(trigger("sync_skipped", { order: { syncStatus: "SKIPPED" } }));
  add(trigger("cancellation_running", { order: { cancellationOperationId: "cancel-0001" } }));
  add(trigger("refunding", { order: { paymentStatus: "REFUNDING" } }));
  add(trigger("refund_unknown", { order: { paymentStatus: "REFUND_UNKNOWN" } }));
  add(trigger("sync_cancelled", { order: { syncStatus: "CANCELLED" } }));
  add(trigger("current_syncing", {
    current: paidOrder(1, { status: "SYNCING", syncStatus: "SYNCING", syncOperationId: "op-khac", version: 1 }),
  }));
  add(trigger("current_succeeded", {
    current: paidOrder(1, { status: "SYNC_SUCCESS", syncStatus: "SYNC_SUCCESS", hkOrderNumber: HK_ORDER, version: 5 }),
  }));
  add(trigger("current_deleted", { current: null }));

  // audit_logs.
  add(trigger("audit_exists", {
    set: { [auditPath(`pos-order-paid-${id}`)]: { id: `pos-order-paid-${id}`, notes: "đã có từ trước" } }, hk: fresh(),
  }));
  add(trigger("audit_without_device", { order: { deviceId: undefined }, hk: fresh() }));
  add(trigger("audit_device_null", { order: { deviceId: null }, hk: fresh() }));
  add(trigger("audit_without_created_by", { order: { createdBy: undefined } }));
  add(trigger("audit_without_operator_name", { order: { operatorName: undefined } }));
  add(trigger("audit_without_payment_method", { order: { paymentMethodId: undefined } }));
  // Bản nháp chọn QR, lúc thu đổi sang tiền mặt: old_value giữ cách trả của bản trước.
  add(trigger("audit_payment_method_changed", {
    before: draftOf(paidOrder(1, {
      paymentMethod: "QR_CODE", paymentMethodId: "QR_CODE", paymentMethodName: "Chuyển khoản",
    })),
    hk: fresh(),
  }));
  add(trigger("audit_updated_at_invalid", { order: { updatedAt: "khong-phai-gio" } }));
  add(trigger("audit_updated_at_short_date", { order: { updatedAt: "2026-12-28" }, hk: fresh() }));

  // Lần đẩy lại sau khi lịch hay thu ngân xếp lại đơn (bản trước SYNC_FAILED).
  add(trigger("requeued_new", { before: failedOrder(), after: queuedOrder(), hk: fresh() }));
  // Số lần thử dạng chuỗi: lỗi sau khi đã có mã 鲸舰 thì JPOS nối chuỗi ("2" + 1 = "21"); lỗi khi chưa có mã thì
  // Math.max đổi ra số.
  add(trigger("requeued_retry_text", {
    before: failedOrder(1, { sync: { retryCount: "2", lastError: "x", syncedAt: null } }),
    after: queuedOrder(1, { sync: { retryCount: "2", lastError: "x", syncedAt: null } }),
    hk: [created(), NETWORK],
  }));
  add(trigger("requeued_retry_text_refused", {
    before: failedOrder(1, { sync: { retryCount: "2", lastError: "x", syncedAt: null } }),
    after: queuedOrder(1, { sync: { retryCount: "2", lastError: "x", syncedAt: null } }),
    hk: [refused(5001, "Sản phẩm không tồn tại")],
  }));
  add(trigger("requeued_retry_text_success", {
    before: failedOrder(1, { ...NUMBERED, sync: { retryCount: "2", lastError: "x", syncedAt: null } }),
    after: queuedOrder(1, { ...NUMBERED, sync: { retryCount: "2", lastError: "x", syncedAt: null } }), hk: [PAID],
  }));
  add(trigger("requeued_sync_missing", {
    before: without(failedOrder(), "sync"), after: without(queuedOrder(), "sync"), hk: [created(), NETWORK],
  }));
  add(trigger("requeued_sync_null", {
    before: failedOrder(1, { sync: null }), after: queuedOrder(1, { sync: null }), hk: [created(), NETWORK],
  }));
  add(trigger("requeued_numbered_unpaid", {
    before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED), hk: [UNPAID, payDone(), PAID],
  }));
  add(trigger("requeued_numbered_paid", { before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED), hk: [PAID] }));
  add(trigger("requeued_numbered_paying", { before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED), hk: [PAYING] }));
  add(trigger("requeued_numbered_failed_payment", {
    before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED), hk: [FAILED_PAYMENT, payDone(), PAID],
  }));
  add(trigger("requeued_numbered_status_text_paid", {
    before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED), hk: [payStatus("2", "已支付")],
  }));
  add(trigger("requeued_numbered_status_text_unpaid", {
    before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED), hk: [payStatus("0", "待支付"), payDone(), PAID],
  }));
  add(trigger("requeued_numbered_status_text_failed", {
    before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED), hk: [payStatus("3", "支付失败"), payDone(), PAID],
  }));
  add(trigger("requeued_numbered_status_missing", {
    before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED), hk: [ok({ orderNumber: HK_ORDER })],
  }));
  add(trigger("requeued_numbered_query_refused", {
    before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED), hk: [refused(500, "Lỗi hệ thống")],
  }));
  add(trigger("requeued_numbered_query_network", {
    before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED), hk: [NETWORK],
  }));
  add(trigger("requeued_numbered_refused_but_paid", {
    before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED),
    hk: [raw({ success: false, code: 1, msg: "Lỗi", data: { orderNumber: HK_ORDER, payStatus: 2 } })],
  }));
  add(trigger("requeued_first_payment_missing", {
    before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED), hk: [NO_PAYMENT_RECORD, payDone(), PAID],
  }));
  add(trigger("requeued_payment_missing_attempted", {
    before: failedOrder(1, { ...NUMBERED, remotePaymentAttemptedAt: iso(NOW - 20 * MINUTE_MS) }),
    after: queuedOrder(1, { ...NUMBERED, remotePaymentAttemptedAt: iso(NOW - 20 * MINUTE_MS) }),
    hk: [NO_PAYMENT_RECORD],
  }));
  add(trigger("requeued_payment_missing_flag_false", {
    before: failedOrder(1, { ...NUMBERED, hkCreateAttempted: false }),
    after: queuedOrder(1, { ...NUMBERED, hkCreateAttempted: false }), hk: [NO_PAYMENT_RECORD],
  }));
  add(trigger("requeued_payment_missing_other_message", {
    before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED),
    hk: [refused(2001, "Không tìm thấy đơn")],
  }));
  add(trigger("requeued_payment_missing_message_spaces", {
    before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED),
    hk: [refused(2001, "  THÔNG TIN ĐẶT HÀNG THANH TOÁN KHÔNG TỒN TẠI  "), payDone(), PAID],
  }));
  add(trigger("requeued_payment_missing_with_data", {
    before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED),
    hk: [raw({ success: false, code: 2001, msg: "Thông tin đặt hàng thanh toán không tồn tại", data: {} })],
  }));
  add(trigger("requeued_amount_text", {
    before: failedOrder(1, { ...NUMBERED, remoteActualPayment: "2000" }),
    after: queuedOrder(1, { ...NUMBERED, remoteActualPayment: "2000" }), hk: [UNPAID, payDone(), PAID],
  }));
  add(trigger("requeued_amount_missing", {
    before: failedOrder(1, without(NUMBERED, "remoteActualPayment")),
    after: queuedOrder(1, without(NUMBERED, "remoteActualPayment")), hk: [UNPAID, payDone(), PAID],
  }));
  add(trigger("requeued_retry_two_success", {
    before: failedOrder(1, { ...NUMBERED, sync: { retryCount: 2, lastError: "x", syncedAt: null } }),
    after: queuedOrder(1, { ...NUMBERED, sync: { retryCount: 2, lastError: "x", syncedAt: null } }), hk: [PAID],
  }));

  // Không chắc lần trước đã tạo đơn 鲸舰 hay chưa: chờ đối chiếu, không gọi 鲸舰.
  add(trigger("flag_true_without_number", { order: { hkCreateAttempted: true } }));
  add(trigger("flag_missing_initial", { after: without(paidOrder(), "hkCreateAttempted"), hk: fresh() }));
  add(trigger("flag_missing_rewritten_version", {
    after: without(paidOrder(), "hkCreateAttempted"), current: without(paidOrder(1, { version: 1 }), "hkCreateAttempted"),
  }));
  add(trigger("flag_missing_rewritten_time", {
    after: without(paidOrder(), "hkCreateAttempted"),
    current: without(paidOrder(1, { updatedAt: iso(NOW - MINUTE_MS) }), "hkCreateAttempted"),
  }));
  add(trigger("flag_missing_requeued", {
    before: without(failedOrder(), "hkCreateAttempted"), after: without(queuedOrder(), "hkCreateAttempted"),
  }));
  add(trigger("flag_null", { order: { hkCreateAttempted: null } }));
  add(trigger("reconcile_retry_count_high", {
    order: { hkCreateAttempted: true, sync: { retryCount: 7, lastError: null, syncedAt: null } },
  }));
  add(trigger("reconcile_retry_count_text", {
    order: { hkCreateAttempted: true, sync: { retryCount: "9", lastError: null, syncedAt: null } },
  }));

  // Tổng tiền không hợp lệ: không gọi 鲸舰.
  add(trigger("total_negative", { order: { totalAmount: -1 } }));
  add(trigger("total_fraction", { order: { totalAmount: 2000.5 } }));
  add(trigger("total_text", { order: { totalAmount: "2000" } }));
  add(trigger("total_missing", { order: { totalAmount: undefined } }));
  add(trigger("total_unsafe", { order: { totalAmount: 2 ** 53 } }));
  add(trigger("total_invalid_flag_true", { order: { totalAmount: -1, hkCreateAttempted: true } }));
  // Mã đơn rỗng, chưa thử tạo: lần ghi lỗi đổi mã thành null (`hkOrderNumber || null`).
  add(trigger("total_invalid_number_empty", { order: { totalAmount: -1, hkOrderNumber: "" } }));
  add(trigger("total_invalid_numbered", {
    before: failedOrder(1, { ...NUMBERED, totalAmount: -1 }), after: queuedOrder(1, { ...NUMBERED, totalAmount: -1 }),
  }));

  // order_create.
  add(trigger("create_refused", { hk: [refused(5001, "Sản phẩm không tồn tại")] }));
  add(trigger("create_refused_without_code", { hk: [raw({ success: false, msg: "Lỗi tạo đơn" })] }));
  // Thiếu `success` mà có mã đơn: `!createResponse.success` vẫn coi là thất bại.
  add(trigger("create_success_missing", {
    hk: [raw({ code: 0, msg: "", data: { orderNumber: HK_ORDER, totalAmount: 2000, actualPayment: 2000 } })],
  }));
  add(trigger("create_refused_with_number", {
    hk: [raw({ success: false, code: 4001, msg: "Lỗi tạo đơn", data: { orderNumber: HK_ORDER } })],
  }));
  add(trigger("create_network", { hk: [NETWORK] }));
  add(trigger("create_timeout", { hk: [TIMEOUT] }));
  add(trigger("create_http_error", { hk: [reply(502, "Bad Gateway", "Bad Gateway", { "content-type": "text/plain" })] }));
  add(trigger("create_without_number", { hk: [ok({ totalAmount: 2000, actualPayment: 2000 })] }));
  add(trigger("create_number_not_text", { hk: [created({ orderNumber: 12345 })] }));
  add(trigger("create_number_blank", { hk: [created({ orderNumber: "   " })] }));
  add(trigger("create_data_null", { hk: [raw({ success: true, code: 0, msg: "", data: null })] }));
  add(trigger("create_number_spaces", { hk: [created({ orderNumber: `  ${HK_ORDER}  ` }), payDone(), PAID] }));
  add(trigger("create_amount_text", { hk: [created({ actualPayment: "2000" }), payDone(), PAID] }));
  add(trigger("create_amount_text_spaces", { hk: [created({ actualPayment: " 2000 " }), payDone(), PAID] }));
  add(trigger("create_amount_zero", { hk: [created({ actualPayment: 0 }), payDone(), PAID] }));
  add(trigger("create_amount_negative", { hk: [created({ actualPayment: -5 }), payDone(), PAID] }));
  add(trigger("create_amount_fraction", { hk: [created({ actualPayment: 2000.5 }), payDone(), PAID] }));
  add(trigger("create_amount_missing", { hk: [ok({ orderNumber: HK_ORDER }), payDone(), PAID] }));
  add(trigger("create_amount_unsafe", { hk: [created({ actualPayment: 2 ** 53 }), payDone(), PAID] }));
  add(trigger("items_not_array", { order: { items: { 0: ITEM } } }));
  add(trigger("item_goods_id_missing", { order: { items: [without(ITEM, "goodsId")] }, hk: fresh() }));

  // order_pay và lần hỏi sau khi trả.
  add(trigger("pay_refused_but_paid", { hk: [created(), refused(3001, "Lỗi trả tiền"), PAID] }));
  add(trigger("pay_refused_unpaid", { hk: [created(), refused(3001, "Lỗi trả tiền"), UNPAID] }));
  add(trigger("pay_network", { hk: [created(), NETWORK] }));
  add(trigger("pay_timeout", { hk: [created(), TIMEOUT] }));
  add(trigger("query_unpaid_after_pay", { hk: [created(), payDone(), UNPAID] }));
  add(trigger("query_network_after_pay", { hk: [created(), payDone(), NETWORK] }));
  add(trigger("query_refused_after_pay", { hk: [created(), payDone(), refused(500, "Lỗi hệ thống")] }));
  add(trigger("query_text_paid_after_pay", { hk: [created(), payDone(), payStatus("2", "已支付")] }));
  add(trigger("query_message_missing_after_pay", {
    hk: [created(), payDone(), raw({ success: true, code: 0, data: { orderNumber: HK_ORDER, payStatus: 1 } })],
  }));
  add(trigger("query_message_null_after_pay", {
    hk: [created(), payDone(), raw({ success: true, code: 0, msg: null, data: { orderNumber: HK_ORDER, payStatus: 1 } })],
  }));

  // Chế độ giả có sẵn của JPOS: không gọi fetch.
  add(trigger("mock_new", { mock: true }));
  add(trigger("mock_requeued_numbered", { before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED), mock: true }));
  add(trigger("mock_amount_kept", {
    before: failedOrder(1, { ...NUMBERED, remoteActualPayment: 3000 }),
    after: queuedOrder(1, { ...NUMBERED, remoteActualPayment: 3000 }), mock: true,
  }));
}

function interleavingCases(add) {
  const id = orderId(1);
  // Lượt đang chờ order_create thì đồng hồ qua 5 phút và lịch gỡ đơn kẹt: đơn chờ đối chiếu, lượt cũ dừng ở lần ghi sau.
  add(trigger("stale_recovered_during_create", {
    hk: [meanwhile(created(), { nested: { advance: 5 * MINUTE_MS + SECOND_MS, run: "schedule" } })],
  }));
  // Như trên khi đơn đã có mã 鲸舰: lịch xếp lại đơn, lượt cũ không ghi được kết quả.
  add(trigger("stale_requeued_during_pay", {
    before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED),
    hk: [UNPAID, meanwhile(payDone(), { nested: { advance: 5 * MINUTE_MS + SECOND_MS, run: "schedule" } }), PAID],
  }));
  // Trigger chạy hai lần cho cùng lần ghi (Cloud Functions có thể giao một sự kiện hai lần): lần sau không giành được.
  add(trigger("trigger_twice", {
    hk: [meanwhile(created(), { nested: { run: "trigger" } }), payDone(), PAID],
  }));
  // JPULSE hủy đơn lúc đang trả: lượt đẩy không ghi kết quả.
  add(trigger("cancelled_during_pay", {
    hk: [created(), meanwhile(payDone(), {
      during: { [orderPath(id)]: { cancellationOperationId: "cancel-0001", syncStatus: "CANCELLED" } },
    }), PAID],
  }));
  add(trigger("deleted_during_create", { hk: [meanwhile(created(), { during: { [orderPath(id)]: null } })] }));
  add(trigger("replaced_during_pay", {
    hk: [created(), meanwhile(payDone(), { during: { [orderPath(id)]: { syncOperationId: "op-khac" } } }), PAID],
  }));
  add(trigger("failed_elsewhere_during_query", {
    before: failedOrder(1, NUMBERED), after: queuedOrder(1, NUMBERED),
    hk: [meanwhile(UNPAID, { during: { [orderPath(id)]: { status: "SYNC_FAILED" } } })],
  }));
  add(trigger("deleted_during_failing_create", { hk: [meanwhile(NETWORK, { during: { [orderPath(id)]: null } })] }));
}

function scheduleCases(add) {
  const failed = (number, overrides) => failedOrder(number, overrides);
  add(schedule("empty", []));
  add(schedule("failed_one", [failed(1)]));
  add(schedule("failed_numbered", [failed(1, NUMBERED)]));
  add(schedule("failed_attempted_without_number", [failed(1, { hkCreateAttempted: true })]));
  add(schedule("failed_flag_missing", [without(failed(1), "hkCreateAttempted")]));
  add(schedule("failed_retry_four", [failed(1, { sync: { retryCount: 4, lastError: "x", syncedAt: null } })]));
  add(schedule("failed_retry_five", [failed(1, { sync: { retryCount: 5, lastError: "x", syncedAt: null } })]));
  add(schedule("failed_retry_fraction", [failed(1, { sync: { retryCount: 4.5, lastError: "x", syncedAt: null } })]));
  add(schedule("failed_retry_negative", [failed(1, { sync: { retryCount: -1, lastError: "x", syncedAt: null } })]));
  add(schedule("failed_retry_text", [failed(1, { sync: { retryCount: "1", lastError: "x", syncedAt: null } })]));
  add(schedule("failed_retry_missing", [failed(1, { sync: { lastError: "x", syncedAt: null } })]));
  add(schedule("failed_sync_missing", [without(failed(1), "sync")]));
  add(schedule("failed_package", [failed(1, { orderKind: "MEMBER_PACKAGE" })]));
  add(schedule("failed_cancel_locked", [failed(1, { cancellationOperationId: "cancel-0001" })]));
  add(schedule("failed_send_sale_false", [failed(1, { sendSaleToHk: false })]));
  add(schedule("failed_waiting", [waitingOrder(1)]));
  add(schedule("failed_version_missing", [without(failed(1), "version")]));
  add(schedule("failed_payment_status_missing", [without(failed(1), "paymentStatus")]));
  // Đơn lỗi thiếu updatedAt: truy vấn đơn lỗi không xét updatedAt; lệnh ghi song song mang previousUpdatedAt null.
  add(schedule("failed_updated_at_missing", [without(failed(1), "updatedAt")]));
  add(schedule("stale_numbered", [syncingOrder(1, NUMBERED)]));
  add(schedule("stale_without_number", [syncingOrder(1)]));
  add(schedule("stale_flag_false", [syncingOrder(1, { hkCreateAttempted: false })]));
  add(schedule("stale_at_cutoff", [syncingOrder(1, { ...NUMBERED, updatedAt: iso(NOW - 5 * MINUTE_MS) })]));
  add(schedule("stale_fresh", [syncingOrder(1, { ...NUMBERED, updatedAt: iso(NOW - 5 * MINUTE_MS + 1) })]));
  add(schedule("stale_package", [syncingOrder(1, { orderKind: "MEMBER_PACKAGE" })]));
  add(schedule("stale_cancel_locked", [syncingOrder(1, { ...NUMBERED, syncStatus: "CANCELLED" })]));
  add(schedule("stale_updated_at_timestamp", [
    syncingOrder(1, { ...NUMBERED, updatedAt: { $timestamp: iso(NOW - 6 * MINUTE_MS) } }),
  ]));
  add(schedule("stale_updated_at_missing", [without(syncingOrder(1, NUMBERED), "updatedAt")]));
  add(schedule("stale_updated_at_short", [syncingOrder(1, { ...NUMBERED, updatedAt: "2026-12-28" })]));
  // updatedAt là mảng: phép so của JavaScript đổi mảng thành chuỗi, nhưng truy vấn Firestore chỉ so chuỗi với chuỗi.
  add(schedule("stale_updated_at_array", [syncingOrder(1, { ...NUMBERED, updatedAt: [iso(NOW - 6 * MINUTE_MS)] })]));
  add(schedule("mixed", [
    failed(1), failed(2, NUMBERED), syncingOrder(3, NUMBERED), syncingOrder(4), paidOrder(5),
    syncingOrder(6, { ...NUMBERED, updatedAt: iso(NOW - MINUTE_MS) }),
    paidOrder(7, { status: "SYNC_SUCCESS", syncStatus: "SYNC_SUCCESS", hkOrderNumber: "HK-7", version: 5 }),
  ]));
  // Hơn 50 đơn lỗi: một lượt chỉ lấy 50 đơn (sắp theo số lần thử rồi mã đơn).
  const many = [];
  for (let number = 101; number <= 156; number += 1) {
    many.push(failed(number, { sync: { retryCount: number % 3, lastError: "x", syncedAt: null } }));
  }
  add(schedule("failed_many", many));
  // Hơn 100 đơn kẹt qua nhiều trang, có đơn gói chen giữa (bị bỏ qua, không tính).
  const stale = [];
  for (let number = 201; number <= 330; number += 1) {
    const updatedAt = iso(NOW - (6 * MINUTE_MS) - (330 - number) * SECOND_MS);
    stale.push(number % 7 === 0
      ? syncingOrder(number, { orderKind: "MEMBER_PACKAGE", updatedAt })
      : syncingOrder(number, { ...NUMBERED, updatedAt }));
  }
  add(schedule("stale_many", stale));
  // Như trên, mà mã đơn nhỏ lại mới hơn: lượt gỡ 100 đơn cũ nhất theo updatedAt, không theo mã đơn.
  const newestFirst = [];
  for (let number = 401; number <= 501; number += 1) {
    newestFirst.push(syncingOrder(number, {
      ...NUMBERED, updatedAt: iso(NOW - 6 * MINUTE_MS - (number - 401) * SECOND_MS),
    }));
  }
  add(schedule("stale_many_newest_first", newestFirst));
  // Lịch xếp lại rồi Firestore gọi trigger đẩy đơn cho lần ghi đó.
  add(schedule("failed_then_sync", [failed(1, NUMBERED)], { chain: true, hk: [UNPAID, payDone(), PAID] }));
  add(schedule("failed_new_then_sync", [failed(1)], { chain: true, hk: fresh() }));
  add(schedule("stale_then_sync", [syncingOrder(1, NUMBERED)], { chain: true, hk: [PAID] }));
  add(schedule("waiting_then_nothing", [syncingOrder(1)], { chain: true }));
}

function summaryCases(add) {
  const order = (overrides = {}) => paidOrder(1, { version: 2, ...overrides });
  const existing = (overrides = {}) => ({ ...clone(buildPosOrderSummary(order())), ...overrides });
  add(summary("new", paidOrder()));
  add(summary("new_with_version", order()));
  add(summary("member", order({ member: { uid: "uid-an", fullName: " Nguyễn Văn An ", phone: "+84 900 000 011" } })));
  add(summary("phone_local", order({ member: { fullName: "An", phone: "0900000011" } })));
  add(summary("phone_84_short", order({ member: { fullName: "An", phone: "8412" } })));
  add(summary("phone_84_eleven", order({ member: { fullName: "An", phone: "84900000011" } })));
  add(summary("phone_letters", order({ member: { fullName: "An", phone: "abc" } })));
  add(summary("phone_blank", order({ member: { fullName: "   ", phone: "   " } })));
  add(summary("phone_number_type", order({ member: { fullName: "An", phone: 900000011 } })));
  add(summary("member_null", order({ member: null })));
  add(summary("member_without_phone", order({ member: { fullName: "An" } })));
  add(summary("name_number_type", order({ member: { fullName: 12, phone: "0900000011" } })));
  add(summary("product_names", order({
    items: [ITEM, { ...ITEM, goodsName: " Vé test " }, { ...ITEM, goodsName: "" }, { ...ITEM, goodsName: "  " },
      { ...ITEM, goodsId: "p-food", goodsName: "Nước suối", quantity: 2, price: 15000 }],
  })));
  add(summary("items_empty", order({ items: [] })));
  add(summary("items_not_array", order({ items: { 0: ITEM } })));
  add(summary("goods_name_missing", order({ items: [without(ITEM, "goodsName")] })));
  add(summary("goods_name_number", order({ items: [{ ...ITEM, goodsName: 5 }] })));
  add(summary("item_price_missing", order({ items: [without(ITEM, "price")] })));
  for (const status of ["DRAFT", "LOCAL_PAID", "SYNCING", "SYNC_FAILED", "SYNC_SUCCESS", "CANCELLED", "WEIRD"]) {
    add(summary(`sync_status_from_${status.toLowerCase()}`, without(order({ status }), "syncStatus", "paymentStatus")));
  }
  add(summary("sync_status_kept", order({ syncStatus: "SKIPPED" })));
  // `if (order.syncStatus)`: null hay chuỗi rỗng thì suy từ status.
  add(summary("sync_status_null", order({ syncStatus: null })));
  add(summary("sync_status_empty", order({ syncStatus: "" })));
  add(summary("payment_status_kept", order({ paymentStatus: "REFUNDED", status: "CANCELLED", cancelledAt: PAID_AT })));
  add(summary("source_missing", without(order(), "source")));
  add(summary("source_jpulse", order({ source: "JPULSE" })));
  add(summary("optional_present", order({
    hkOrderNumber: HK_ORDER, remoteOrderId: "R-0001", cancelledAt: iso(NOW - MINUTE_MS),
  })));
  add(summary("optional_missing", without(order(), "hkOrderNumber", "paidAt")));
  add(summary("operator_missing", without(order(), "operatorId")));
  add(summary("created_at_missing", without(order(), "createdAt")));
  add(summary("updated_at_missing", without(order(), "updatedAt")));
  add(summary("version_text", order({ version: "3" }), { existing: existing({ version: 2 }) }));
  add(summary("version_null", order({ version: null })));
  add(summary("local_order_id_other", order({ localOrderId: "ORD-KHAC" }), { orderId: orderId(1) }));
  add(summary("timestamps", order({ paidAt: { $timestamp: PAID_AT }, createdAt: { $timestamp: CREATED_AT } })));

  // So phiên bản với tóm tắt đang có.
  add(summary("existing_older_version", order(), { existing: existing({ version: 1 }) }));
  // Ghi đè cả tài liệu (không merge): trường chỉ bản cũ có thì mất.
  add(summary("existing_older_extra_field", order(), { existing: existing({ version: 1, cancelReason: "cũ" }) }));
  add(summary("existing_newer_version", order(), { existing: existing({ version: 3 }) }));
  add(summary("existing_same_newer_time", order({ updatedAt: iso(NOW) }), { existing: existing() }));
  add(summary("existing_same_same_time", order(), { existing: existing({ customerName: "Cũ" }) }));
  add(summary("existing_same_older_time", order({ updatedAt: iso(NOW - 9 * MINUTE_MS) }), { existing: existing() }));
  add(summary("existing_version_text", order({ updatedAt: iso(NOW) }), { existing: existing({ version: "2" }) }));
  add(summary("existing_version_missing", order(), { existing: without(existing(), "version") }));
  add(summary("existing_version_null", order({ version: 0 }), { existing: existing({ version: null }) }));
  add(summary("existing_version_garbage", order(), { existing: existing({ version: "abc" }) }));
  add(summary("existing_updated_at_timestamp", order(), {
    existing: existing({ updatedAt: { $timestamp: iso(NOW - MINUTE_MS) } }),
  }));
  add(summary("existing_tombstone_newer", order(), { existing: { version: 5, updatedAt: iso(NOW), is_deleted: true } }));
  add(summary("existing_tombstone_older", order(), { existing: { version: 1, updatedAt: iso(NOW), is_deleted: true } }));
  add(summary("incoming_updated_at_missing", without(order(), "updatedAt"), { existing: existing() }));
  add(summary("incoming_version_missing_existing_zero", paidOrder(), {
    existing: existing({ version: 0, updatedAt: iso(NOW - 9 * MINUTE_MS) }),
  }));
}

function retryCases(add) {
  const id = orderId(1);
  const link = (number = HK_ORDER) => ({ localOrderId: id, hkOrderNumber: number });
  add(retry("link_unpaid", link(), { hk: [UNPAID] }));
  add(retry("link_paid", link(), { hk: [PAID] }));
  add(retry("link_failed_payment", link(), { hk: [FAILED_PAYMENT] }));
  add(retry("link_status_text_paid", link(), { hk: [payStatus("2", "已支付")] }));
  add(retry("link_status_text_unpaid", link(), { hk: [payStatus("0", "待支付")] }));
  add(retry("link_paying", link(), { hk: [PAYING] }));
  add(retry("link_other_number", link(), { hk: [ok({ orderNumber: "HK-KHAC", payStatus: 0 })] }));
  add(retry("link_number_missing_in_reply", link(), { hk: [ok({ payStatus: 0 })] }));
  add(retry("link_refused", link(), { hk: [NO_PAYMENT_RECORD] }));
  add(retry("link_refused_with_status", link(), {
    hk: [raw({ success: false, code: 1, msg: "Lỗi", data: { orderNumber: HK_ORDER, payStatus: 0 } })],
  }));
  add(retry("link_network", link(), { hk: [NETWORK] }));
  add(retry("link_padded", link(` ${HK_ORDER} `), { hk: [UNPAID] }));
  add(retry("link_longest", link("H".repeat(64)), { hk: [ok({ orderNumber: "H".repeat(64), payStatus: 0 })] }));
  add(retry("link_too_long", link("H".repeat(65))));
  add(retry("link_invalid_characters", link("HK ORD")));
  add(retry("link_empty", link("")));
  add(retry("link_spaces_only", link("   ")));
  add(retry("link_not_text", link(12345)));
  add(retry("link_null", link(null)));
  add(retry("link_not_waiting", link(), {
    set: { [orderPath(id)]: failedOrder(1, { hkCreateAttempted: true }) },
  }));
  add(retry("link_has_number", link(), {
    set: { [orderPath(id)]: waitingOrder(1, { hkOrderNumber: "HK-CU" }) },
  }));
  add(retry("link_already_linked", link(), {
    set: {
      [orderPath(id)]: waitingOrder(1),
      [orderPath(orderId(2))]: paidOrder(2, { status: "SYNC_SUCCESS", syncStatus: "SYNC_SUCCESS", hkOrderNumber: HK_ORDER }),
    },
    hk: [UNPAID],
  }));
  add(retry("link_order_local_paid", link(), { set: { [orderPath(id)]: paidOrder(1) } }));
  add(retry("link_order_cancel_locked", link(), {
    set: { [orderPath(id)]: waitingOrder(1, { cancellationOperationId: "cancel-0001" }) },
  }));
  add(retry("link_order_missing", link(), { set: {} }));
  add(retry("link_order_id_invalid", { localOrderId: "ORD-1", hkOrderNumber: HK_ORDER }));
  add(retry("link_other_warehouse_device", link(), { device: DEVICE_OTHER }));
  add(retry("link_without_permission", link(), { uid: "user-2" }));
  add(retry("link_number_set_during_query", link(), {
    hk: [meanwhile(UNPAID, { during: { [orderPath(id)]: { hkOrderNumber: "HK-KHAC" } } })],
  }));
  add(retry("link_requeued_during_query", link(), {
    hk: [meanwhile(UNPAID, { during: { [orderPath(id)]: { status: "LOCAL_PAID", syncStatus: "PENDING" } } })],
  }));
  // Trong lúc hỏi 鲸舰, một đơn khác được gắn đúng mã này: lần ghi trong transaction thấy và từ chối.
  add(retry("link_linked_elsewhere_during_query", link(), {
    hk: [meanwhile(UNPAID, { during: { [orderPath(orderId(2))]: { hkOrderNumber: HK_ORDER } } })],
    set: {
      [orderPath(id)]: waitingOrder(1),
      [orderPath(orderId(2))]: paidOrder(2, { status: "SYNC_SUCCESS", syncStatus: "SYNC_SUCCESS", hkOrderNumber: "HK-2" }),
    },
  }));
  add(retry("link_mock", link(), { mock: true }));
  // Liên kết xong, Firestore gọi trigger đẩy đơn cho lần ghi đó: đơn đã có mã nên hỏi 鲸舰 trước.
  add(retry("link_then_sync", link(), { hk: [UNPAID, UNPAID, payDone(), PAID], chain: true }));
  add(retry("link_paid_then_sync", link(), { hk: [PAID, PAID], chain: true }));
  // Không kèm mã: đơn chờ đối chiếu thì không xếp lại (đã có ở đợt 2, giữ để so cùng một nền).
  add(retry("plain_waiting", { localOrderId: id }));
  add(retry("plain_failed", { localOrderId: id }, { set: { [orderPath(id)]: failedOrder(1) }, chain: true, hk: fresh() }));
}

// ---------- Bảng luật thuần ----------

function ruleCases() {
  const statuses = ["DRAFT", "LOCAL_PAID", "SYNCING", "SYNC_FAILED", "SYNC_SUCCESS", "CANCELLED", undefined, null, 1];
  const kinds = [undefined, "STANDARD", "MEMBER_PACKAGE", null, "OTHER"];
  const shouldSynchronize = [];
  for (const before of statuses) {
    for (const after of ["LOCAL_PAID", "SYNCING", undefined]) {
      for (const kind of kinds) {
        shouldSynchronize.push({
          input: toFixture([before, after, kind]),
          ...pure(() => lifecycle.shouldSynchronizeRemoteOrder(before, after, kind ?? "STANDARD")),
        });
      }
    }
  }
  const guardOrders = [
    paidOrder(), paidOrder(1, { status: "SYNCING" }), paidOrder(1, { status: "SYNC_FAILED" }),
    paidOrder(1, { orderKind: "MEMBER_PACKAGE" }), paidOrder(1, { orderKind: null }), paidOrder(1, { sendSaleToHk: false }),
    paidOrder(1, { sendSaleToHk: "false" }), paidOrder(1, { syncStatus: "SKIPPED" }), paidOrder(1, { syncStatus: "CANCELLED" }),
    paidOrder(1, { cancellationOperationId: "c" }), paidOrder(1, { cancellationOperationId: "" }),
    paidOrder(1, { paymentStatus: "REFUNDING" }), paidOrder(1, { paymentStatus: "REFUNDED" }),
    paidOrder(1, { paymentStatus: "REFUND_UNKNOWN" }), paidOrder(1, { paymentStatus: null }),
    without(paidOrder(), "paymentStatus"),
  ];
  const guards = guardOrders.map((order) => ({
    input: order,
    claim: lifecycle.canClaimRemoteOrderSync(order),
    queue: lifecycle.canQueueRemoteOrderRetry(order),
    continue: lifecycle.canContinueRemoteOrderSync(order),
  }));
  const cutoff = iso(NOW - 5 * MINUTE_MS);
  const staleInputs = [
    syncingOrder(1), syncingOrder(1, { updatedAt: cutoff }), syncingOrder(1, { updatedAt: iso(NOW - 4 * MINUTE_MS) }),
    syncingOrder(1, { updatedAt: "2026-12-28" }), syncingOrder(1, { updatedAt: "z" }), syncingOrder(1, { orderKind: "MEMBER_PACKAGE" }),
  ];
  const stale = staleInputs.map((order) => ({ input: order, cutoff, result: lifecycle.canRecoverStaleRemoteOrderSync(order, cutoff) }));
  const applyInputs = [
    [undefined, { version: 0, updatedAt: "a" }], [{}, { version: 0, updatedAt: "a" }], [{ version: 1 }, { version: 2, updatedAt: "a" }],
    [{ version: 3 }, { version: 2, updatedAt: "a" }], [{ version: 2, updatedAt: "b" }, { version: 2, updatedAt: "c" }],
    [{ version: 2, updatedAt: "c" }, { version: 2, updatedAt: "c" }], [{ version: 2, updatedAt: "d" }, { version: 2, updatedAt: "c" }],
    [{ version: "2", updatedAt: "b" }, { version: 2, updatedAt: "c" }], [{ version: null }, { version: -1, updatedAt: "a" }],
    [{ version: "abc" }, { version: 2, updatedAt: "a" }], [{ version: 2, updatedAt: 5 }, { version: 2, updatedAt: "a" }],
    [{ version: 2 }, { version: "3", updatedAt: "a" }], [{ version: 2 }, { version: "1", updatedAt: "a" }],
    [{ version: 2, updatedAt: "b" }, { version: 2, updatedAt: undefined }], [{ version: true }, { version: 1, updatedAt: "a" }],
    [{ version: 2, updatedAt: "é" }, { version: 2, updatedAt: "z" }], [{ version: 2, updatedAt: "Z" }, { version: 2, updatedAt: "a" }],
  ];
  const applySummary = applyInputs.map(([current, incoming]) => ({
    input: toFixture([current, incoming]), ...pure(() => shouldApplyOrderSummary(current, incoming)),
  }));
  return { shouldSynchronize, guards, stale, applySummary };
}

// ---------- Chạy ----------

function jposCommit() {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

/** Sau lượt chính, Firestore gọi trigger đẩy đơn cho từng đơn vừa bị ghi (bản trước, bản sau thật), theo mã đơn. */
async function runChain(before, after) {
  const events = [];
  for (const [documentPath, data] of Object.entries(after)) {
    const parts = documentPath.split("/");
    if (parts.length !== 2 || parts[0] !== "pos_orders") continue;
    const old = before[documentPath];
    if (old !== undefined && canonical(old) === canonical(data)) continue;
    const event = { orderId: parts[1], before: old ?? null, after: data };
    record.event = event;
    events.push({ ...event, ...(await runTrigger(onOrderLocalPaid, event)) });
  }
  return events;
}

async function runScenario(scenario) {
  const documents = { ...BASES[scenario.base] };
  for (const [documentPath, data] of Object.entries(scenario.set)) {
    if (data === null) delete documents[documentPath];
    else documents[documentPath] = data;
  }
  await seed(documents);
  const before = await dump();
  process.env.HK_API_BASE_URL = scenario.mock ? "" : HK.baseUrl;
  Object.assign(record, {
    seed: scenario.name, steps: [...scenario.hk], hk: [], shadow: [], random: {}, problems: [], last: before,
    event: scenario.event ?? null,
  });
  timers.setTime(RealDate.parse(scenario.now));
  record.active = true;
  let expected;
  let events;
  try {
    if (scenario.kind === "trigger") {
      expected = await runTrigger(onOrderLocalPaid, scenario.event);
    } else if (scenario.kind === "summary") {
      expected = await runTrigger(onPosOrderSummaryChanged, scenario.event);
    } else if (scenario.kind === "schedule") {
      const start = record.shadow.length;
      try {
        await retryFailedOrderSyncs.run({});
        expected = { result: null };
      } catch (error) {
        expected = thrown(error);
      }
      sortShadowFrom(start);
    } else {
      expected = await invoke(clone(scenario.data), scenario.uid);
    }
    if (scenario.chain) events = await runChain(before, await dump());
  } finally {
    record.active = false;
    timers.setTime(NOW);
  }
  if (record.steps.length > 0) record.problems.push(`còn ${record.steps.length} phản hồi 鲸舰 chưa dùng`);
  if (scenario.mock && record.hk.length > 0) record.problems.push("chế độ giả mà vẫn gọi fetch");
  const problems = record.problems.map((problem) => `${scenario.name}: ${problem} -> ${JSON.stringify(expected)}`);
  const after = await dump();
  const entry = {
    name: scenario.name,
    kind: scenario.kind,
    base: scenario.base,
    set: clone(scenario.set),
    now: scenario.now,
    mock: scenario.mock,
    ...(scenario.event ? { event: clone(scenario.event) } : {}),
    ...(scenario.kind === "callable" ? { uid: scenario.uid, data: clone(scenario.data) } : {}),
    chain: scenario.chain ?? false,
    expected,
    ...(events ? { events } : {}),
    writes: changes(before, after),
    hk: record.hk,
    shadow: record.shadow,
    random: record.random,
  };
  return { entry, problems };
}

test("sinh bộ tình huống đơn hàng nền qua backend JJL", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  timers = t.mock.timers;
  const scenarios = [];
  const names = new Set();
  const problems = [];
  const cases = [];
  const add = (scenario) => cases.push(scenario);
  triggerCases(add);
  interleavingCases(add);
  scheduleCases(add);
  summaryCases(add);
  retryCases(add);
  for (const scenario of cases) {
    if (names.has(scenario.name)) throw new Error(`Trùng tên tình huống ${scenario.name}`);
    names.add(scenario.name);
    const { entry, problems: found } = await runScenario(scenario);
    scenarios.push(entry);
    problems.push(...found);
  }
  if (process.env.POS_ORDER_JOB_SCENARIOS_DEBUG) {
    fs.writeFileSync(process.env.POS_ORDER_JOB_SCENARIOS_DEBUG, `${scenarios.map((entry) => JSON.stringify({
      name: entry.name, expected: entry.expected.error ?? entry.expected.result, writes: Object.keys(entry.writes),
      hk: entry.hk.map((item) => `${JSON.parse(item.body).action}:${item.reply.kind}`),
      shadow: entry.shadow.map((item) => item.command.operation), random: entry.random,
      events: entry.events?.map((event) => event.error ?? null),
    })).join("\n")}\n`, "utf8");
  }
  assert.deepEqual(problems, [], "phản hồi 鲸舰 soạn sẵn không khớp số lần JPOS gọi");
  const rules = ruleCases();

  // Soát nhanh: tình huống chính phải ra đúng như đọc từ code, để bộ sinh hỏng thì biết ngay.
  const byName = Object.fromEntries(scenarios.map((entry) => [entry.name, entry]));
  const id = orderId(1);
  const actionsOf = (name) => byName[name].hk.map((item) => JSON.parse(item.body).action);
  const bodyOf = (name, index) => JSON.parse(JSON.parse(byName[name].hk[index].body).body);
  const written = (name) => Object.keys(byName[name].writes);
  const orderOf = (name, number = 1) => byName[name].writes[orderPath(orderId(number))];
  const shadowOf = (name) => byName[name].shadow.map((item) => item.command.operation);
  const errorOf = (name) => {
    assert.ok(byName[name].expected.error, `${name}: phải là lỗi`);
    return byName[name].expected.error;
  };
  const resultOf = (name) => {
    assert.ok(byName[name].expected.result, `${name}: ${JSON.stringify(byName[name].expected)}`);
    return byName[name].expected.result;
  };

  assert.deepEqual(actionsOf("cash_new"), ["order_create", "order_pay", "order_pay_query"]);
  assert.deepEqual(bodyOf("cash_new", 0), { Uid: "", GoodsItems: [{ GoodsId: "p-ticket", Quantity: "1" }] });
  assert.deepEqual(bodyOf("cash_new", 1), { OrderNumber: HK_ORDER, PayAmount: 2000 });
  assert.deepEqual(bodyOf("cash_new", 2), { OrderNumber: HK_ORDER });
  assert.equal(byName.cash_new.hk[0].timeout, 45_000);
  assert.equal(JSON.parse(byName.cash_new.hk[0].body).version, "11.7.1");
  assert.deepEqual(written("cash_new"), [auditPath(`pos-order-paid-${id}`), orderPath(id)]);
  assert.equal(orderOf("cash_new").status, "SYNC_SUCCESS");
  assert.equal(orderOf("cash_new").version, 5);
  assert.deepEqual(shadowOf("cash_new"), [
    "sync-claim", "sync-create-attempt", "sync-remote-order", "sync-pay-attempt", "sync-finish",
  ]);
  assert.equal(byName.cash_new.shadow[0].command.initialRevision, true);
  assert.equal(byName.cash_new.random.operation.length, 1);
  assert.deepEqual(bodyOf("member_order", 0).Uid, "uid-an");
  assert.deepEqual(bodyOf("items_quantities", 0).GoodsItems.map((item) => item.Quantity), ["1", "2", "1.5"]);
  assert.deepEqual(written("package_order"), []);
  assert.deepEqual(written("status_unchanged"), []);
  assert.deepEqual(written("send_sale_false"), [auditPath(`pos-order-paid-${id}`)]);
  assert.deepEqual(shadowOf("send_sale_false"), []);
  assert.equal(errorOf("audit_without_created_by").type, "Error");
  assert.deepEqual(written("audit_without_created_by"), []);
  assert.deepEqual(written("requeued_new"), [auditPath(`pos-order-retry-${id}-1`), orderPath(id)]);
  assert.deepEqual(actionsOf("requeued_numbered_unpaid"), ["order_pay_query", "order_pay", "order_pay_query"]);
  assert.deepEqual(actionsOf("requeued_numbered_paid"), ["order_pay_query"]);
  assert.equal(orderOf("requeued_numbered_paying").status, "SYNC_FAILED");
  assert.equal(orderOf("requeued_first_payment_missing").status, "SYNC_SUCCESS");
  assert.equal(orderOf("requeued_payment_missing_attempted").status, "SYNC_FAILED");
  assert.equal(orderOf("requeued_retry_text").sync.retryCount, "21");
  assert.equal(orderOf("requeued_retry_text_refused").sync.retryCount, 5);
  assert.equal(orderOf("requeued_retry_text_success").sync.retryCount, "2");
  assert.equal(errorOf("before_without_status").type, "Error");
  assert.deepEqual(written("after_deleted"), []);
  assert.equal(errorOf("link_linked_elsewhere_during_query").status, "ALREADY_EXISTS");
  assert.equal(orderOf("flag_true_without_number").sync.requiresHkReconciliation, true);
  assert.deepEqual(actionsOf("flag_true_without_number"), []);
  assert.equal(orderOf("flag_missing_initial").status, "SYNC_SUCCESS");
  assert.equal(orderOf("flag_missing_rewritten_version").sync.lastError, RECONCILE);
  assert.equal(orderOf("total_negative").sync.lastError,
    "Tổng tiền đơn POS không hợp lệ; cần đối soát trước khi đồng bộ OpenAPI.");
  assert.equal(orderOf("create_refused").sync.lastError, RECONCILE);
  assert.equal(orderOf("pay_refused_unpaid").sync.lastError, "order_pay thất bại: [3001] Lỗi trả tiền");
  assert.equal(orderOf("pay_network").hkOrderNumber, HK_ORDER);
  assert.equal(orderOf("create_number_spaces").hkOrderNumber, HK_ORDER);
  assert.equal(orderOf("create_amount_zero").remoteActualPayment, null);
  assert.ok(orderOf("mock_new").hkOrderNumber.startsWith("O-MOCK-"));
  assert.equal(orderOf("mock_new").remoteActualPayment, 100);
  assert.deepEqual(actionsOf("mock_new"), []);
  assert.equal(orderOf("stale_recovered_during_create").sync.requiresHkReconciliation, true);
  assert.deepEqual(shadowOf("stale_recovered_during_create"), ["sync-claim", "sync-create-attempt", "sync-requeue"]);
  assert.deepEqual(shadowOf("trigger_twice"), [
    "sync-claim", "sync-create-attempt", "sync-remote-order", "sync-pay-attempt", "sync-finish",
  ]);
  assert.equal(byName.trigger_twice.random.operation.length, 2);
  assert.equal(orderOf("cancelled_during_pay").status, "SYNCING");
  assert.deepEqual(written("empty"), []);
  assert.equal(orderOf("failed_one").status, "LOCAL_PAID");
  assert.equal(orderOf("failed_attempted_without_number").sync.requiresHkReconciliation, true);
  assert.deepEqual(written("failed_retry_five"), []);
  assert.deepEqual(written("failed_retry_text"), []);
  assert.deepEqual(written("failed_package"), []);
  assert.equal(byName.stale_numbered.shadow[0].command.staleBefore, iso(NOW - 5 * MINUTE_MS));
  assert.equal(orderOf("stale_at_cutoff").status, "LOCAL_PAID");
  assert.deepEqual(written("stale_fresh"), []);
  assert.deepEqual(written("stale_updated_at_timestamp"), []);
  assert.equal(Object.keys(byName.failed_many.writes).length, 50);
  assert.equal(Object.keys(byName.stale_many.writes).length, 100);
  assert.equal(byName.failed_then_sync.events.length, 1);
  assert.equal(orderOf("failed_then_sync").status, "SYNC_SUCCESS");
  assert.deepEqual(written("failed_then_sync"), [auditPath(`pos-order-retry-${id}-1`), orderPath(id)]);
  assert.equal(byName.summary_new.writes[summaryPath(id)].version, 0);
  assert.equal(byName.summary_member.writes[summaryPath(id)].normalizedPhone, "0900000011");
  assert.deepEqual(byName.summary_product_names.writes[summaryPath(id)].productNames, ["Vé test", "Nước suối"]);
  assert.equal(errorOf("summary_phone_number_type").type, "TypeError");
  assert.equal(errorOf("summary_sync_status_from_weird").type, "Error");
  assert.deepEqual(written("summary_existing_newer_version"), []);
  assert.deepEqual(written("summary_existing_same_same_time"), []);
  assert.deepEqual(resultOf("link_unpaid"), { localOrderId: id, status: "LOCAL_PAID", queued: true });
  assert.equal(orderOf("link_unpaid").hkOrderNumber, HK_ORDER);
  assert.deepEqual(bodyOf("link_unpaid", 0), { OrderNumber: HK_ORDER });
  assert.equal(errorOf("link_paying").message, "HK chưa xác nhận mã đơn ở trạng thái có thể đồng bộ.");
  assert.equal(errorOf("link_already_linked").status, "ALREADY_EXISTS");
  assert.equal(errorOf("link_not_waiting").message, "Đơn này không cần liên kết mã HK.");
  assert.equal(errorOf("link_too_long").status, "INVALID_ARGUMENT");
  assert.deepEqual(resultOf("link_number_set_during_query"), { localOrderId: id, status: "SYNC_FAILED", queued: false });
  assert.equal(orderOf("link_then_sync").status, "SYNC_SUCCESS");
  assert.deepEqual(shadowOf("link_then_sync"), ["sync-retry", "sync-claim", "sync-pay-attempt", "sync-finish"]);
  // Không tình huống nào gọi ra ngoài 鲸舰 giả; chỉ ba collection của phần này bị ghi.
  const WRITABLE = /^(pos_orders|audit_logs|pos_order_summaries)\/[^/]+$/;
  for (const entry of scenarios) {
    assert.ok(Object.keys(entry.writes).every((item) => WRITABLE.test(item)), entry.name);
    // Chỉ tài liệu mà "bên khác" xóa lúc JPOS chờ 鲸舰 mới mất.
    const deleted = new Set(entry.hk.flatMap((step) => Object.entries(step.reply.during ?? {})
      .filter(([, fields]) => fields === null).map(([documentPath]) => documentPath)));
    assert.ok(
      Object.entries(entry.writes).every(([documentPath, item]) => item !== null || deleted.has(documentPath)),
      `${entry.name}: không xóa tài liệu`,
    );
  }

  const output = {
    source: {
      jpos_commit: jposCommit(),
      generator: "functions/test/posOrderJobScenarios.emulator.js",
      generated_at: iso(NOW),
      tz: process.env.TZ,
    },
    hk: { base_url: HK.baseUrl, app_id: HK.appId, key: HK.key },
    shadow: { url: SHADOW_URL, store_tokens: STORE_TOKENS },
    bases: BASES,
    rules,
    scenarios,
  };
  if (process.env.POS_ORDER_JOB_SCENARIOS_OUT) {
    fs.writeFileSync(process.env.POS_ORDER_JOB_SCENARIOS_OUT, `${JSON.stringify(output, null, 1)}\n`, "utf8");
  }
});
