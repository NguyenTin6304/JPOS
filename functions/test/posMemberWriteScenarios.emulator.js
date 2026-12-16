/* eslint-disable @typescript-eslint/no-require-imports */
// JJL bước C, đợt 4, phần 4.2: sinh bộ tình huống đăng ký thành viên, nạp bù, bán gói thành viên qua backend để backend
// JJL phát lại (jjl-data-sync, api/tests/fixtures/pos_member_write_scenarios.json). 6 thao tác của getPosAuthSession:
// registerMember, resumeMemberRegistration, compensateMemberBalance, prepareMemberPackageOrder, sellMemberPackageCash,
// finalizeMemberPackageSale.
//
// Chạy chính code JPOS đã build (lib/) trên Firestore emulator, không bao giờ trên project thật:
// - 鲸舰 (HK): địa chỉ `.invalid`, mã ứng dụng và khóa giả; `fetch` là bản giả trả lần lượt các phản hồi soạn sẵn của tình
//   huống (kết quả, từ chối, lỗi HTTP, mất kết nối, hết giờ). Không có gì ra mạng. Các tình huống `mock_*` chạy ở chế độ
//   giả có sẵn của JPOS (HK_API_BASE_URL rỗng), khi đó JPOS không gọi `fetch`.
// - Lệnh ghi song song của đơn gói: SHADOW_BACKEND_URL là một địa chỉ `.invalid`, `fetch` bắt thân lệnh và trả như backend
//   đã nhận, nên ghi lại đúng lệnh JPOS gửi.
// - Giờ đóng băng trong một lần gọi. Số ngẫu nhiên cố định theo tên tình huống: mã giữ chỗ đăng ký và mã đăng ký app không
//   gửi (randomUUID), mã yêu cầu hóa đơn của gói có giá Việt Nam (createInvoiceRequestToken).
//
// Mỗi tình huống: Firestore trước (một nền cộng phần sửa), giờ, đầu vào, các phản hồi của 鲸舰. Ghi lại: kết quả hay lỗi
// như khung callable trả; tài liệu bị ghi (kể cả collection con `attempts`, hóa đơn của đơn); từng yêu cầu gửi 鲸舰 (URL,
// header, thân kể cả chữ ký, thời gian chờ) và phản hồi; từng lệnh ghi song song; các số ngẫu nhiên đã dùng. Các nền
// `registered`, `in_flight`, `compensated`, `drafts`, `sold` là trạng thái thật do các lần gọi `setup_*` để lại. Kèm các
// bảng luật thuần.
//
//   npm run build && TZ=UTC FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 GCLOUD_PROJECT=demo-jjl-pos-members \
//     POS_MEMBER_WRITE_SCENARIOS_OUT=<file> node --test test/posMemberWriteScenarios.emulator.js
//
// POS_MEMBER_WRITE_SCENARIOS_DEBUG=<file> (không bắt buộc) ghi thêm bản tóm tắt mỗi tình huống, để soát nhanh khi sửa bộ
// sinh.
//
// Dữ liệu đều là dữ liệu giả: số điện thoại 09000000xx, email đuôi example.invalid.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const nodeCrypto = require("node:crypto");
const { execSync } = require("node:child_process");

const PROJECT = "demo-jjl-pos-members";
if (process.env.GCLOUD_PROJECT !== PROJECT || process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:8085") {
  throw new Error(`Chỉ chạy trên emulator 127.0.0.1:8085 với GCLOUD_PROJECT=${PROJECT}.`);
}
if (process.env.TZ !== "UTC") {
  throw new Error("Chạy với TZ=UTC: Cloud Functions chạy giờ UTC.");
}
const OWN_VARIABLES = [
  "HK_API_BASE_URL", "HK_API_APP_ID", "HK_API_KEY", "HK_API_VERSION", "HK_API_SHOP_ID", "HK_MEMBER_IMPORT_BASE_URL",
  "JOYWORLD_USER", "JOYWORLD_PASS", "JOYWORLD_BASE_URL", "SHADOW_BACKEND_URL", "SHADOW_DELIVERY", "SHADOW_STORE_TOKENS",
];
for (const name of OWN_VARIABLES) {
  if (process.env[name] !== undefined) {
    throw new Error(`Bỏ biến ${name}: bộ sinh tự đặt khóa giả, không gọi 鲸舰, JoyWorld hay backend thật.`);
  }
}

const WAREHOUSE = "wh-store-1";
const OTHER_WAREHOUSE = "wh-store-2";
// 鲸舰 giả: địa chỉ không bao giờ phân giải được, mã ứng dụng và khóa giả. HK_API_VERSION không đặt: lệnh không ghi phiên
// bản riêng gửi 11.7.1 như mặc định của JPOS.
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
const invoiceToken = require("../lib/order/invoiceRequestToken");
const memberPolicy = require("../lib/member/memberPolicy");
const packagePolicy = require("../lib/member/packagePolicy");
const memberMapper = require("../lib/services/memberMapper");
const packageService = require("../lib/services/memberPackageService");
const registrationService = require("../lib/services/memberRegistrationService");
const hkApi = require("../lib/services/hkApiService");

const EMULATOR_DOCUMENTS =
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`;
const MINUTE_MS = 60 * 1000;

// 10:00 ngày 14/12/2026 giờ Việt Nam.
const NOW = RealDate.UTC(2026, 11, 14, 3, 0, 0, 0);
const iso = (ms) => new RealDate(ms).toISOString();
const sha256 = (value) => nodeCrypto.createHash("sha256").update(value).digest("hex");
const clone = (value) => JSON.parse(JSON.stringify(value));

/** Bỏ các khóa trong `keys` khỏi bản sao của `value` (trường thiếu hẳn, khác với null). */
function without(value, ...keys) {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

// ---------- Ghi lại một lần gọi ----------

const record = {
  active: false, seed: "", script: null, steps: [], hk: [], shadow: [], random: {}, problems: [], last: {},
};
const real = { fetch: globalThis.fetch, randomUUID: nodeCrypto.randomUUID };

/** Giá trị ngẫu nhiên cố định thứ n của một chỗ dùng (`tag`), băm từ tên tình huống; ghi lại theo thứ tự dùng. */
function take(tag, make) {
  const list = (record.random[tag] ??= []);
  const value = make(sha256(`${tag}:${record.seed}:${list.length + 1}`));
  list.push(value);
  return value;
}

// Khung gọi trực tiếp hàm bị thay: dòng 0 là "Error", 1 là callerFrame, 2 là hàm thay thế, 3 là nơi gọi. Chỉ xét khung
// này, không xét cả ngăn xếp (ngăn xếp có cả các khung async của code JPOS).
const callerFrame = () => (new Error().stack ?? "").split("\n")[3] ?? "";

function uuidOf(hex) {
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// Code JPOS gọi `(0, node_crypto_1.randomUUID)()`: tra thuộc tính lúc gọi, nên thay được trên module. Chỉ thay lời gọi từ
// hai chỗ của phần này; thư viện khác vẫn dùng bản thật.
nodeCrypto.randomUUID = function randomUUID(...args) {
  if (record.active) {
    const stack = callerFrame();
    if (/memberRegistrationService\.js:/.test(stack)) return take("lease", uuidOf);
    if (/[\\/]member[\\/]functions\.js:/.test(stack)) return take("operation", uuidOf);
    if (/[\\/]lib[\\/]/.test(stack)) record.problems.push(`randomUUID lạ: ${stack.trim()}`);
  }
  return real.randomUUID(...args);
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

const timeoutError = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

// Các lượt hỏi 鲸舰 khi đọc gói chạy cùng lúc với nhau và với các lượt đọc Firestore (Promise.all): không chụp Firestore
// ở đó, để giữ nguyên thứ tự trả lời. Lúc này lượt gọi chưa ghi gì.
const CONCURRENT_ACTIONS = new Set([
  "setmeal_getsellgoods", "basic_account_list", "setmeal_passticket_details", "order_precalculate",
]);

// Lệnh ghi song song: bắt thân lệnh, trả như backend đã nhận. 鲸舰 giả: phản hồi lấy lần lượt trong danh sách của tình
// huống, hay từ một hàm theo lệnh. Lỗi ném ra ở đây bị code JPOS bắt, nên chỗ sai của bộ sinh ghi vào `problems`.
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
  const reply = record.script ? record.script(JSON.parse(envelope.body), envelope) : record.steps.shift();
  if (!reply) {
    record.problems.push(`鲸舰 bị gọi quá số phản hồi đã soạn: ${envelope.action} ${envelope.body}`);
    throw new Error("bo-sinh: het phan hoi");
  }
  const step = {
    method: init.method, url, headers: { ...init.headers }, body: init.body, timeout: timeout ? timeout.ms : null, reply,
  };
  record.hk.push(step);
  if (!CONCURRENT_ACTIONS.has(envelope.action)) {
    // Firestore lúc JPOS gửi: các trường đã đổi so với lần chụp trước (đầu lượt gọi, hay lần gửi trước), và số lệnh ghi
    // song song đã gửi. Rồi một bên khác ghi (nếu tình huống cho), như lúc JPOS đang chờ 鲸舰.
    step.shadow_sent = record.shadow.length;
    const now = await dump();
    step.seen = fieldChanges(record.last, now);
    record.last = now;
    if (reply.during) {
      await applyDuring(reply.during);
      record.last = await dump();
    }
  } else if (reply.during) {
    record.problems.push(`đổi tài liệu lúc hỏi gói: ${envelope.action}`);
  }
  if (reply.kind === "network") throw new TypeError("fetch failed");
  if (reply.kind === "timeout") {
    timeout.controller.abort(timeoutError());
    throw init.signal.reason;
  }
  if (reply.kind === "body-timeout" || reply.kind === "body-reset") {
    const failure = reply.kind === "body-timeout" ? timeoutError() : new TypeError("terminated");
    const stream = new ReadableStream({ start(controller) { controller.error(failure); } });
    return new Response(stream, { status: reply.status, headers: reply.headers });
  }
  return new Response(reply.body, { status: reply.status, statusText: reply.statusText, headers: reply.headers });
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

/** Kết quả hay lỗi của một hàm thuần: tên lớp lỗi, và câu báo với lỗi do chính JPOS ném. */
function pure(work) {
  try {
    return { result: toFixture(work()) };
  } catch (error) {
    const type = error?.constructor?.name ?? typeof error;
    if (error instanceof HttpsError) return { error: { type, code: error.code, message: error.message } };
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

// ---------- 鲸舰 giả ----------

const reply = (status, body, statusText = "", headers = { "content-type": "application/json" }) =>
  ({ kind: "response", status, statusText, headers, body });
const NETWORK = { kind: "network" };
const TIMEOUT = { kind: "timeout" };
const BODY_RESET = { kind: "body-reset", status: 200, headers: {} };
/** Kết quả thành công; `extra` thêm hay thay trường ở ngoài `data` (msg, desc…). */
const ok = (data, extra = {}) => reply(200, JSON.stringify({ success: true, msg: "", code: 0, data, desc: "", ...extra }), "OK");
/** 鲸舰 từ chối: HTTP 200, `success: false`. */
const refused = (code, msg, extra = {}) =>
  reply(200, JSON.stringify({ success: false, msg, code, data: null, desc: "", ...extra }), "OK");
/** Câu trả lời viết tay (thiếu trường, sai kiểu). */
const raw = (body) => reply(200, JSON.stringify(body), "OK");

// ---------- Dữ liệu mẫu ----------

const SHOP = 101;
const OTHER_SHOP = 102;
const DEVICE = "device-1";
const DEVICE_OTHER = "device-2";
const DEVICE_LOCKED = "device-3";
const DEVICE_SECOND = "device-4";
const credentialOf = (deviceId) => `credential-of-${deviceId}`;
const deviceAuth = (deviceId = DEVICE) => ({ device_id: deviceId, device_credential: credentialOf(deviceId) });

const NEW_PHONE = "0900000001";
const NEW_UID = "f0e1d2c3b4a5968778695a4b3c2d1e0f";
const MOCK_UID = "mock-member-account";
const AN = "uid-an";
const AN_PHONE = "0900000011";
const CHI = "uid-chi";
const CHI_PHONE = "0900000013";
const DUNG = "uid-dung";
const DUNG_PHONE = "0900000014";
const memberPath = (uid) => `pos_members/${uid}`;
const op = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const regId = (phone, shop = SHOP) => registrationService.registrationId(shop, phone);
const intentPath = (id) => `pos_member_registration_requests/${id}`;
const compensationPath = (operationId) => `pos_member_compensations/${operationId}`;
const orderPath = (id) => `pos_orders/${id}`;
const orderId = (number) => `ORD-1765681200000-PKG${String(number).padStart(3, "0")}`;

const PKG = "pkg-100";
const PKG_VN = "pkg-vn";
const LUCKY_PATH = `pos_lucky_draw_settings/${WAREHOUSE}`;
const VIETNAM_STORE = `pos_vietnam_product_settings/${WAREHOUSE}`;
const VIETNAM_PKG = `${VIETNAM_STORE}/products/${PKG_VN}`;
const WAIT = "HK chưa xác nhận đơn có thể thanh toán. Hãy kiểm tra hoặc thử lại đơn hiện tại.";

function user(overrides = {}) {
  return {
    username: "Cashier.One", email: "cashier.one@example.invalid", full_name: "Thu Ngân Một", employee_id: "E001",
    status: "ACTIVE", is_deleted: false, workplace_facility_id: WAREHOUSE, mfa_enabled: false, ...overrides,
  };
}

function assignment(overrides = {}) {
  return {
    user_id: "user-1", warehouse_id: WAREHOUSE, role_id: "editor", assigned_by: "admin-1", valid_from: "2026-11-01",
    valid_until: null, is_active: true, is_deleted: false, scope_origin: "DIRECT", ...overrides,
  };
}

function device(deviceId, overrides = {}) {
  return {
    name: `Quay ${deviceId}`, status: "ACTIVE", is_deleted: false, warehouse_id: WAREHOUSE,
    credential_hash: sha256(credentialOf(deviceId)), payment_latency_optimization_enabled: true, ...overrides,
  };
}

const AN_PROFILE = {
  fullName: "Nguyễn Văn An", phone: AN_PHONE, nickName: "An", gender: "MALE", birthDate: "1990-01-02",
  email: "an@example.invalid",
};

/** Hồ sơ đang dùng, đã qua lần tra đầu tiên của 2.0.x (có số bản). */
function member(uid, profile = {}, overrides = {}) {
  const editable = { ...AN_PROFILE, ...profile };
  return {
    schemaVersion: 1, remoteUid: uid, mid: `mid-${uid}`, memberCode: null, ...editable,
    shopId: SHOP, warehouseId: WAREHOUSE, createdBy: "user-1", updatedBy: "user-1",
    createdAt: "2026-11-01T03:00:00.000Z", updatedAt: "2026-12-01T03:00:00.000Z",
    lastRemoteSyncAt: "2026-11-01T03:00:00.000Z", profileRevision: 3, remoteConfirmedRevision: 3,
    remoteSnapshot: editable, syncStatus: "SYNCED", syncLease: null, ...overrides,
  };
}

/** Hồ sơ nhập hàng loạt từ danh sách 鲸舰 (memberImportPolicy.ts): chưa gán điểm bán, chưa có số bản. */
function importedMember(uid, profile = {}, overrides = {}) {
  const editable = { ...AN_PROFILE, email: null, ...profile };
  return {
    schemaVersion: 1, remoteUid: uid, mid: null, memberCode: "CARD-CHI-1", ...editable, shopId: SHOP,
    warehouseId: "hk-shop-101", hkImportUnassigned: true, createdBy: "hk-member-import", updatedBy: "hk-member-import",
    createdAt: "2026-11-20T01:00:00.000Z", updatedAt: "2026-11-20T01:00:00.000Z",
    lastRemoteSyncAt: "2026-11-20T01:00:00.000Z",
    hkSnapshot: {
      memberAcctId: uid, memberId: "MID-CHI", shopId: SHOP, realName: editable.fullName, phone: editable.phone, sex: 2,
      isEnabled: true, memberCardList: [{ memberCode: "CARD-CHI-1" }], balance: 12.5,
    },
    hkImportHash: sha256(uid), hkImportedAt: "2026-11-20T01:00:00.000Z", hkImportCompleteness: "member_list",
    hkImportMissingFields: ["email"], ...overrides,
  };
}

function baseState() {
  return {
    "users/user-1": user(),
    "users/user-2": user({ username: "viewer", email: "viewer@example.invalid", full_name: "Chỉ Đăng Nhập", employee_id: "E002" }),
    "users/user-3": user({
      username: "other", email: "other@example.invalid", full_name: "Cửa Hàng Khác", employee_id: "E003",
      workplace_facility_id: OTHER_WAREHOUSE,
    }),
    "users/user-4": user({ username: "admin", email: "admin@example.invalid", full_name: "Quản Trị", employee_id: "E004" }),
    "users/user-6": user({ username: "nologin", email: "nologin@example.invalid", full_name: "Không Bán", employee_id: "E006" }),
    "users/user-8": user({ username: "text", email: "text@example.invalid", full_name: "Quyền Dạng Chuỗi", employee_id: "E008" }),
    "users/user-9": user({ username: "locked", email: "locked@example.invalid", full_name: "Bị Khóa", employee_id: "E009", status: "SUSPENDED" }),
    "users/user-10": user({ username: "store", email: "store@example.invalid", full_name: "Quản Lý Cửa Hàng", employee_id: "E010" }),
    "users/user-11": user({ username: "global", email: "global@example.invalid", full_name: "Nạp Bù Toàn Hệ Thống", employee_id: "E011" }),
    "roles/editor": { is_deleted: false, permissions: { "pos.login": true, "pos.members.compensate": true } },
    "roles/viewer": { is_deleted: false, permissions: { "pos.login": true } },
    "roles/admin": { is_deleted: false, permissions: { "*": true } },
    "roles/no_login": { is_deleted: false, permissions: { "pos.members.compensate": true } },
    "roles/text": { is_deleted: false, permissions: { "pos.login": true, "pos.members.compensate": "true" } },
    "roles/compensate_only": { is_deleted: false, permissions: { "pos.members.compensate": true } },
    "user_warehouse_roles/assign-1": assignment(),
    "user_warehouse_roles/assign-2": assignment({ user_id: "user-2", role_id: "viewer" }),
    "user_warehouse_roles/assign-3": assignment({ user_id: "user-3", warehouse_id: OTHER_WAREHOUSE }),
    "user_warehouse_roles/assign-4": assignment({ user_id: "user-4", role_id: "admin", warehouse_id: null }),
    "user_warehouse_roles/assign-6": assignment({ user_id: "user-6", role_id: "no_login" }),
    "user_warehouse_roles/assign-8": assignment({ user_id: "user-8", role_id: "text" }),
    "user_warehouse_roles/assign-9": assignment({ user_id: "user-9" }),
    "user_warehouse_roles/assign-10": assignment({ user_id: "user-10", role_id: "admin" }),
    "user_warehouse_roles/assign-11a": assignment({ user_id: "user-11", role_id: "viewer" }),
    "user_warehouse_roles/assign-11b": assignment({ user_id: "user-11", role_id: "compensate_only", warehouse_id: null }),
    [`warehouses/${WAREHOUSE}`]: {
      name: "Landmark Store", code: "LM81", type: "STORE", status: "ACTIVE", is_deleted: false, address: "Q1",
    },
    [`warehouses/${OTHER_WAREHOUSE}`]: { name: "Beta Store", code: "BT01", type: "STORE", status: "ACTIVE", is_deleted: false },
    [`pos_devices/${DEVICE}`]: device(DEVICE),
    [`pos_devices/${DEVICE_OTHER}`]: device(DEVICE_OTHER, { warehouse_id: OTHER_WAREHOUSE }),
    [`pos_devices/${DEVICE_LOCKED}`]: device(DEVICE_LOCKED, { status: "REVOKED" }),
    [`pos_devices/${DEVICE_SECOND}`]: device(DEVICE_SECOND),
    [memberPath(AN)]: member(AN),
    [memberPath(CHI)]: importedMember(CHI, { fullName: "Lê Thị Chi", phone: CHI_PHONE, gender: "FEMALE" }),
    [memberPath(DUNG)]: member(DUNG, { fullName: "Phạm Dũng", phone: DUNG_PHONE, nickName: "Dũng" }, { shopId: OTHER_SHOP }),
    [LUCKY_PATH]: {
      enabled: true, packageTicketCounts: { [PKG]: 2, [PKG_VN]: 1 }, updatedAt: "2026-12-01T03:00:00.000Z",
      updatedBy: "user-4",
    },
    [VIETNAM_STORE]: { enabled: true, member_packages_enabled: true, updated_at: "2026-12-01T03:00:00.000Z" },
    [VIETNAM_PKG]: {
      version: 3, selling_price_vnd: 120000, vat_rate: "8%", effective_date: "2026-12-01", send_sale_to_hk: true,
      import_from_hk: true,
    },
  };
}

const BASES = { main: baseState() };

// ---------- Phản hồi 鲸舰 của từng phần ----------

const joined = (uid = NEW_UID, mid = "MID-0001") => ok({ uid, mid }, { msg: "Đăng ký thành công" });
/** Tra theo số điện thoại khi đối chiếu đăng ký: tài khoản ở từng cửa hàng trong `items`. */
function byPhone(overrides = {}, item = {}) {
  return ok({
    mid: "MID-0001", phone: NEW_PHONE, realName: "Trần Thị Bé", sex: "female",
    items: [{ shopId: SHOP, shopName: "Cửa hàng số 1", uid: NEW_UID, levelName: "Thường", storedValues: [], ...item }],
    ...overrides,
  });
}
const added = (totalValue = 25, extra = {}) => ok({ totalValue }, { msg: "Nạp bù thành công", ...extra });

const listItem = (goodsId, overrides = {}) => ({
  goodsId, goodsName: `Gói ${goodsId}`, category: 1, price: 100000, remark: " Gói nạp điểm ", badge: "HOT", ...overrides,
});
const catalog = (items = [listItem(PKG), listItem(PKG_VN, { goodsName: "Gói Việt Nam" })]) => ok({ goodsItems: items });
const ACCOUNTS = [
  { key: "acct-principal", value: "Tiền gốc", extendAttr: 1, unit: "VND" },
  { key: "acct-bonus", value: "Tiền thưởng", extendAttr: 2, unit: "Điểm" },
  { shopAcctId: "acct-turns", name: "Lượt chơi", extendAttr: "6", unit: "Lượt" },
];
const accounts = (rows = ACCOUNTS) => ok(rows);
function detail(goodsId, overrides = {}) {
  return ok({
    setMealId: goodsId, setMealName: `Chi tiết ${goodsId}`, category: 1, price: 92593, afterTaxPrice: 100000, taxRate: 8,
    taxRateType: 1, amount: 100,
    giveConfigs: [
      { shopAcctId: "acct-bonus", giveAmount: 20, effectiveMode: 1, effectiveDays: 30 },
      { shopAcctId: "acct-turns", giveAmount: "5", effectiveMode: 2, effectiveDays: null },
      { shopAcctId: "acct-unknown", giveAmount: 3 },
      { shopAcctId: "acct-bonus", giveAmount: 0 },
    ],
    ...overrides,
  });
}
const precalc = (totalMoney = 100000, overrides = {}) => ok({
  totalOriginalMoney: totalMoney, totalDiscountMoney: 0, totalMoney, totalQty: 1, goodsList: [], ...overrides,
});
const packageReplies = (goodsId = PKG, total = 100000) => [catalog(), accounts(), detail(goodsId), precalc(total)];

const HK_ORDER = "HK-ORD-0001";
const created = (overrides = {}) => ok({
  orderNumber: HK_ORDER, totalAmount: 100000, discountAmount: 0, actualPayment: 100000, ...overrides,
});
const payStatus = (status, desc, overrides = {}) => ok({ orderNumber: HK_ORDER, payStatus: status, payStatusDesc: desc, ...overrides });
const UNPAID = payStatus(0, "待支付");
const PAID = payStatus(2, "已支付");
const payDone = () => ok({ orderNumber: HK_ORDER });
const NO_PAYMENT_RECORD = refused(2001, "Thông tin đặt hàng thanh toán không tồn tại");
const syncReplies = () => [created(), UNPAID, payDone(), PAID];

/** Trả lời 4 lệnh đọc của bán gói theo tên lệnh: dùng cho các tình huống khung, có khi không tới bước gọi 鲸舰. */
function packageScript(body, envelope) {
  if (envelope.action === "setmeal_getsellgoods") return catalog();
  if (envelope.action === "basic_account_list") return accounts();
  if (envelope.action === "setmeal_passticket_details") return detail(body.setmealId);
  if (envelope.action === "order_precalculate") return precalc();
  return null;
}

// ---------- Các lần gọi ----------

const scope = (overrides = {}) => ({ shopId: SHOP, warehouseId: WAREHOUSE, ...overrides });
const NEW_PROFILE = {
  fullName: "Trần Thị Bé", phone: NEW_PHONE, memberCode: "CARD-0001", gender: "FEMALE", birthDate: "1995-05-06",
  email: "Be.Tran@Example.invalid",
};
const register = (overrides = {}) => scope({ ...NEW_PROFILE, operationId: op(1), ...overrides });
const resume = (id, overrides = {}) => scope({ registrationId: id, ...overrides });
const compensation = (overrides = {}) => scope({
  operationId: op(301), uid: AN, memberCode: "CARD-AN-1", memberName: "Nguyễn Văn An", storedCategory: 6, amount: 10,
  reason: "Máy số 3 nuốt lượt chơi", actionTime: iso(NOW - MINUTE_MS), ...overrides,
});
const AN_BUYER = { uid: AN, memberCode: "CARD-AN-1", fullName: "Nguyễn Văn An", phone: AN_PHONE, levelName: "Thường" };
const CHI_BUYER = { uid: CHI, memberCode: null, fullName: "Lê Thị Chi", phone: CHI_PHONE, levelName: "" };
const sale = (overrides = {}) => scope({ uid: AN, localOrderId: orderId(1), goodsId: PKG, member: AN_BUYER, ...overrides });
const finalize = (id) => ({ localOrderId: id });

/** `shopId`: mã cửa hàng 鲸舰 của backend (HK_API_SHOP_ID), null là không đặt. `mock`: chế độ giả có sẵn của JPOS. */
function call(name, action, payload, options = {}) {
  return {
    name,
    base: options.base ?? "main",
    set: options.set ?? {},
    now: iso(options.now ?? NOW),
    uid: options.uid === undefined ? "user-1" : options.uid,
    data: options.data ?? {
      device_auth: deviceAuth(options.device),
      ...(action === undefined ? {} : { action }),
      ...(payload === undefined ? {} : { payload }),
    },
    shopId: options.shopId === undefined ? SHOP : options.shopId,
    mock: options.mock ?? false,
    hk: options.hk ?? [],
  };
}

const SAMPLES = {
  registerMember: register(),
  resumeMemberRegistration: resume(regId(NEW_PHONE)),
  compensateMemberBalance: compensation(),
  prepareMemberPackageOrder: sale(),
  sellMemberPackageCash: sale(),
  finalizeMemberPackageSale: finalize(orderId(901)),
};

function frameCalls(add) {
  for (const [action, payload] of Object.entries(SAMPLES)) {
    const hk = { hk: packageScript };
    add(`frame_${action}_not_signed_in`, action, payload, { uid: null });
    add(`frame_${action}_other_store`, action, { ...payload, warehouseId: OTHER_WAREHOUSE });
    add(`frame_${action}_no_payload`, action, undefined);
    add(`frame_${action}_null_payload`, action, null);
    add(`frame_${action}_payload_array`, action, [payload]);
    add(`frame_${action}_user_other_store`, action, payload, { uid: "user-3", ...hk });
    add(`frame_${action}_user_without_login`, action, payload, { uid: "user-6", ...hk });
    add(`frame_${action}_user_missing`, action, payload, { uid: "user-none", ...hk });
    add(`frame_${action}_user_suspended`, action, payload, { uid: "user-9", ...hk });
  }
  add("frame_no_device", "registerMember", register(), { data: { action: "registerMember", payload: register() } });
  add("frame_wrong_credential", "compensateMemberBalance", compensation(), {
    data: {
      device_auth: { device_id: DEVICE, device_credential: "khac" }, action: "compensateMemberBalance",
      payload: compensation(),
    },
  });
  add("frame_device_locked", "prepareMemberPackageOrder", sale(), { device: DEVICE_LOCKED });
  add("frame_warehouse_number", "registerMember", register({ warehouseId: 7 }));
  add("frame_compensation_warehouse_number", "compensateMemberBalance", compensation({ warehouseId: 7 }));
  add("frame_sale_warehouse_number", "prepareMemberPackageOrder", sale({ warehouseId: 7 }));
  add("frame_payload_text", "registerMember", "0900000001");
  add("frame_finalize_payload_text", "finalizeMemberPackageSale", orderId(1));
  add("frame_user_record_broken", "compensateMemberBalance", compensation(), {
    set: { "users/user-1": without(user(), "employee_id") },
  });
}

// ---------- Đăng ký ----------

function registrationCalls(add) {
  const R = "registerMember";
  add("register_new", R, register(), { hk: [joined()] });
  add("register_without_operation_id", R, without(register(), "operationId"), { hk: [joined()] });
  add("register_operation_id_number", R, register({ operationId: 12345 }), { hk: [joined()] });
  add("register_operation_id_short", R, register({ operationId: "reg-op-1" }));
  add("register_operation_id_symbols", R, register({ operationId: "reg op 0000000000001" }));
  add("register_operation_id_long", R, register({ operationId: "r".repeat(81) }));
  add("register_phone_formatted", R, register({ phone: " (090) 000-0001 " }), { hk: [joined()] });
  add("register_phone_has_member", R, register({ phone: AN_PHONE }));
  add("register_phone_member_other_shop", R, register({ phone: DUNG_PHONE }), { hk: [joined("uid-dung-101", null)] });
  add("register_minimal_profile", R, register({ memberCode: null, gender: "UNKNOWN", birthDate: "", email: null }), {
    hk: [joined()],
  });
  add("register_operation_id_fifteen", R, register({ operationId: "reg-op-00000001" }));
  add("register_operation_id_sixteen", R, register({ operationId: "reg-op-000000001" }), { hk: [joined()] });
  // Một bên khác ghi yêu cầu lúc JPOS chờ 鲸舰: lượt bị thay (trước hay sau khi 鲸舰 nhận), hay yêu cầu bị xóa.
  const newIntent = intentPath(regId(NEW_PHONE));
  const takenLease = { [newIntent]: { lease: { token: "lease-khac", expiresAt: NOW + MINUTE_MS } } };
  add("register_lease_taken_during_join", R, register(), { hk: [{ ...NETWORK, during: takenLease }] });
  add("register_lease_taken_after_join", R, register(), { hk: [{ ...joined(), during: takenLease }] });
  add("register_intent_deleted_during_join", R, register(), { hk: [{ ...NETWORK, during: { [newIntent]: null } }] });
  add("register_unicode_name", R, register({ fullName: "  Nguyễn Thị Ánh 🌸 " }), { hk: [joined()] });
  add("register_hk_refused", R, register(), { hk: [refused(2001, "Số điện thoại đã tồn tại")] });
  add("register_hk_refused_with_uid", R, register(), { hk: [refused(2001, "Lỗi", { data: { uid: NEW_UID } })] });
  add("register_hk_success_text", R, register(), { hk: [raw({ success: "true", code: 0, msg: "", data: { uid: NEW_UID } })] });
  add("register_hk_network", R, register(), { hk: [NETWORK] });
  add("register_hk_timeout", R, register(), { hk: [TIMEOUT] });
  add("register_hk_http_error", R, register(), { hk: [reply(502, "Bad Gateway", "Bad Gateway")] });
  add("register_hk_not_json", R, register(), { hk: [reply(200, "<html>", "OK")] });
  add("register_hk_null", R, register(), { hk: [reply(200, "null", "OK")] });
  add("register_hk_body_reset", R, register(), { hk: [BODY_RESET] });
  add("register_hk_uid_blank", R, register(), { hk: [joined("   ", "MID-1")] });
  add("register_hk_uid_invalid", R, register(), { hk: [joined("uid có dấu", "MID-1")] });
  add("register_hk_uid_long", R, register(), { hk: [joined("u".repeat(129), "MID-1")] });
  add("register_hk_uid_number", R, register(), { hk: [ok({ uid: 12345, mid: "MID-1" })] });
  add("register_hk_uid_padded", R, register(), { hk: [joined(`  ${NEW_UID}  `, "  MID-1  ")] });
  add("register_hk_mid_number", R, register(), { hk: [ok({ uid: NEW_UID, mid: 7 })] });
  add("register_hk_mid_blank", R, register(), { hk: [joined(NEW_UID, "  ")] });
  add("register_hk_mid_missing", R, register(), { hk: [ok({ uid: NEW_UID })] });
  add("register_hk_data_null", R, register(), { hk: [ok(null)] });
  add("register_hk_data_text", R, register(), { hk: [ok("f0e1")] });
  add("register_profile_exists_same_store", R, register(), {
    set: { [memberPath(NEW_UID)]: member(NEW_UID, { fullName: "Bé Cũ", phone: "0900000099" }) },
    hk: [joined()],
  });
  add("register_profile_exists_other_store", R, register(), {
    set: { [memberPath(NEW_UID)]: member(NEW_UID, { phone: "0900000099" }, { warehouseId: OTHER_WAREHOUSE }) },
    hk: [joined()],
  });
  add("register_profile_exists_other_shop", R, register(), {
    set: { [memberPath(NEW_UID)]: member(NEW_UID, { phone: "0900000099" }, { shopId: OTHER_SHOP }) },
    hk: [joined()],
  });
  add("register_profile_exists_imported", R, register(), {
    set: { [memberPath(NEW_UID)]: importedMember(NEW_UID, { fullName: "", phone: "" }) },
    hk: [joined()],
  });
  add("register_profile_exists_broken", R, register(), {
    set: { [memberPath(NEW_UID)]: { ...member(NEW_UID, { phone: "0900000099" }), schemaVersion: 2 } },
    hk: [joined()],
  });
  add("register_no_full_name", R, register({ fullName: "  " }));
  add("register_phone_letters", R, register({ phone: "09000abc01" }));
  add("register_member_code_symbols", R, register({ memberCode: "CARD 1" }));
  add("register_member_code_long", R, register({ memberCode: "C".repeat(65) }));
  add("register_gender_lower", R, register({ gender: "female" }));
  add("register_birth_date_future", R, register({ birthDate: "2026-12-15" }));
  add("register_birth_date_invalid", R, register({ birthDate: "1995-02-30" }));
  add("register_email_invalid", R, register({ email: "be.tran@" }));
  add("register_shop_text", R, register({ shopId: "101" }));
  add("register_wrong_shop", R, register({ shopId: OTHER_SHOP }));
  add("register_shop_not_configured", R, register(), { shopId: null });
  add("register_admin", R, register(), { uid: "user-4", hk: [joined()] });
  add("register_other_device", R, register(), { device: DEVICE_SECOND, hk: [joined()] });
  add("mock_register_new", R, register(), { mock: true });
  add("mock_register_existing_profile", R, register(), {
    mock: true,
    set: {
      [memberPath(MOCK_UID)]: member(MOCK_UID, { fullName: "Thành viên thử nghiệm", phone: "0900000000", email: null }),
    },
  });
}

/** Đăng ký gửi lại, chạy tiếp: nền `registered` (đã xong), `in_flight` (mất câu trả lời `member_join`). */
function resumeCalls(add) {
  const R = "resumeMemberRegistration";
  const id = regId(NEW_PHONE);
  const inFlight = (overrides = {}) => ({ [intentPath(id)]: { ...clone(BASES.in_flight[intentPath(id)]), ...overrides } });
  const at = (base, options = {}) => ({ base, ...options });
  add("resume_in_flight", R, resume(id), at("in_flight", { hk: [byPhone()] }));
  add("resume_in_flight_shop_text_item", R, resume(id), at("in_flight", { hk: [byPhone({}, { shopId: "101" })] }));
  add("resume_in_flight_other_shop_item", R, resume(id), at("in_flight", { hk: [byPhone({}, { shopId: OTHER_SHOP })] }));
  add("resume_in_flight_phone_differs", R, resume(id), at("in_flight", { hk: [byPhone({ phone: "0900000002" })] }));
  add("resume_in_flight_phone_padded", R, resume(id), at("in_flight", { hk: [byPhone({ phone: ` ${NEW_PHONE} ` })] }));
  add("resume_in_flight_items_missing", R, resume(id), at("in_flight", { hk: [byPhone({ items: undefined })] }));
  add("resume_in_flight_items_object", R, resume(id), at("in_flight", { hk: [byPhone({ items: { shopId: SHOP } })] }));
  add("resume_in_flight_items_null_entry", R, resume(id), at("in_flight", { hk: [byPhone({ items: [null] })] }));
  add("resume_in_flight_uid_number", R, resume(id), at("in_flight", { hk: [byPhone({}, { uid: 77 })] }));
  add("resume_in_flight_phone_number", R, resume(id), at("in_flight", { hk: [byPhone({ phone: 900000001 })] }));
  add("resume_in_flight_mid_number", R, resume(id), at("in_flight", { hk: [byPhone({ mid: 5 })] }));
  add("resume_in_flight_mid_blank", R, resume(id), at("in_flight", { hk: [byPhone({ mid: " " })] }));
  add("resume_in_flight_refused", R, resume(id), at("in_flight", { hk: [refused(1001, "Không tìm thấy thành viên")] }));
  add("resume_in_flight_network", R, resume(id), at("in_flight", { hk: [NETWORK] }));
  add("resume_in_flight_linked_other_phone", R, resume(id), at("in_flight", {
    set: { [memberPath(NEW_UID)]: member(NEW_UID, { phone: "0900000002" }) }, hk: [byPhone()],
  }));
  add("resume_in_flight_linked_same", R, resume(id), at("in_flight", {
    set: { [memberPath(NEW_UID)]: member(NEW_UID, { phone: NEW_PHONE, fullName: "Bé Cũ" }) }, hk: [byPhone()],
  }));
  add("resume_in_flight_linked_shop_text", R, resume(id), at("in_flight", {
    set: { [memberPath(NEW_UID)]: member(NEW_UID, { phone: NEW_PHONE }, { shopId: "101" }) }, hk: [byPhone()],
  }));
  add("resume_lease_active", R, resume(id), at("in_flight", {
    set: inFlight({ lease: { token: "lease-other", expiresAt: NOW + MINUTE_MS } }),
  }));
  add("resume_lease_expired", R, resume(id), at("in_flight", {
    set: inFlight({ lease: { token: "lease-other", expiresAt: NOW - 1 } }), hk: [byPhone()],
  }));
  add("resume_lease_expires_now", R, resume(id), at("in_flight", {
    set: inFlight({ lease: { token: "lease-other", expiresAt: NOW } }), hk: [byPhone()],
  }));
  add("resume_lease_expiry_text", R, resume(id), at("in_flight", {
    set: inFlight({ lease: { token: "lease-other", expiresAt: "99999999999999" } }),
  }));
  add("resume_fifth_attempt", R, resume(id), at("in_flight", { set: inFlight({ attempts: 4 }), hk: [NETWORK] }));
  add("resume_lease_taken_during_lookup", R, resume(id), at("in_flight", {
    hk: [{ ...byPhone(), during: { [intentPath(id)]: { lease: { token: "lease-khac", expiresAt: NOW + MINUTE_MS } } } }],
  }));
  add("resume_sixth_attempt", R, resume(id), at("in_flight", { set: inFlight({ attempts: 5 }), hk: [NETWORK] }));
  add("resume_needs_review", R, resume(id), at("in_flight", {
    set: inFlight({ attempts: 6, state: "NEEDS_REVIEW" }), hk: [byPhone()],
  }));
  add("resume_needs_review_fails_again", R, resume(id), at("in_flight", {
    set: inFlight({ attempts: 6, state: "NEEDS_REVIEW" }), hk: [refused(1001, "Không tìm thấy")],
  }));
  add("resume_prepared", R, resume(id), at("in_flight", {
    set: inFlight({ state: "PREPARED", attempts: 0, lastError: null }), hk: [joined()],
  }));
  add("resume_confirmed", R, resume(id), at("in_flight", {
    set: inFlight({ state: "HK_CONFIRMED", remoteUid: NEW_UID, mid: "MID-0001" }),
  }));
  // Đầu vào đã lưu không phải map: JPOS chép bằng `{...input}` (chuỗi, mảng theo chỉ số).
  add("resume_confirmed_input_text", R, resume(id), at("in_flight", {
    set: inFlight({ state: "HK_CONFIRMED", remoteUid: NEW_UID, mid: "MID-0001", input: "Ab" }),
  }));
  add("resume_confirmed_input_list", R, resume(id), at("in_flight", {
    set: inFlight({ state: "HK_CONFIRMED", remoteUid: NEW_UID, mid: "MID-0001", input: ["x", 5] }),
  }));
  add("resume_confirmed_profile_other_shop", R, resume(id), at("in_flight", {
    set: {
      ...inFlight({ state: "HK_CONFIRMED", remoteUid: NEW_UID, mid: null }),
      [memberPath(NEW_UID)]: member(NEW_UID, { phone: NEW_PHONE }, { shopId: OTHER_SHOP }),
    },
  }));
  add("resume_completed", R, resume(id), at("registered"));
  add("resume_completed_profile_missing", R, resume(id), at("registered", { set: { [memberPath(NEW_UID)]: null } }));
  add("resume_completed_profile_broken", R, resume(id), at("registered", {
    set: { [memberPath(NEW_UID)]: { ...clone(BASES.registered[memberPath(NEW_UID)]), shopId: "abc" } },
  }));
  add("resume_id_invalid", R, resume("abc"), at("in_flight"));
  add("resume_id_uppercase", R, resume(id.toUpperCase()), at("in_flight"));
  add("resume_without_warehouse", R, { registrationId: id, shopId: SHOP }, at("in_flight"));
  add("resume_shop_text", R, resume(id, { shopId: "101" }), at("in_flight", { hk: [byPhone()] }));
  add("resume_shop_missing", R, without(resume(id), "shopId"), at("in_flight"));
  add("resume_wrong_shop", R, resume(id, { shopId: OTHER_SHOP }), at("in_flight"));
  add("resume_shop_not_configured", R, resume(id), at("in_flight", { shopId: null }));
  add("resume_missing_intent", R, resume(id));
  add("resume_intent_other_warehouse", R, resume(id), at("in_flight", {
    set: inFlight({ warehouseId: OTHER_WAREHOUSE }),
  }));
  add("resume_intent_other_shop", R, resume(id), at("in_flight", { set: inFlight({ shopId: OTHER_SHOP }) }));
  add("mock_resume_in_flight", R, resume(id), at("in_flight", { mock: true }));
  add("register_repeat_completed", "registerMember", register(), at("registered"));
  add("register_repeat_other_operation", "registerMember", register({ operationId: op(2) }), at("registered"));
  add("register_repeat_other_info", "registerMember", register({ fullName: "Trần Bé Khác" }), at("registered"));
  add("register_repeat_other_store", "registerMember", register({ warehouseId: OTHER_WAREHOUSE }), at("registered", {
    uid: "user-3", device: DEVICE_OTHER,
  }));
  add("register_repeat_in_flight", "registerMember", register(), at("in_flight", { hk: [byPhone()] }));
  add("register_repeat_lease_active", "registerMember", register(), at("in_flight", {
    set: inFlight({ lease: { token: "lease-other", expiresAt: NOW + MINUTE_MS } }),
  }));
}

// ---------- Nạp bù ----------

function compensationCalls(add) {
  const M = "compensateMemberBalance";
  add("comp_turns", M, compensation(), { hk: [added()] });
  add("comp_money", M, compensation({ storedCategory: 1, amount: 50000 }), { hk: [added(150000)] });
  add("comp_points", M, compensation({ storedCategory: 4, amount: 3 }), { hk: [added(3.5)] });
  add("comp_deduct", M, compensation({ amount: -5 }), { hk: [added(5)] });
  add("comp_deduct_money", M, compensation({ storedCategory: 1, amount: -20000 }), { hk: [added(0)] });
  add("comp_category_default", M, without(compensation(), "storedCategory"), { hk: [added()] });
  add("comp_category_null", M, compensation({ storedCategory: null }), { hk: [added()] });
  add("comp_category_text", M, compensation({ storedCategory: "1" }), { hk: [added()] });
  add("comp_category_two", M, compensation({ storedCategory: 2 }));
  add("comp_operation_upper", M, compensation({ operationId: "ABCDEF00-0000-4000-8000-0000000000AA" }), {
    hk: [added()],
  });
  add("comp_operation_invalid", M, compensation({ operationId: "not-a-uuid" }));
  add("comp_operation_version_nine", M, compensation({ operationId: "00000000-0000-9000-8000-000000000001" }));
  add("comp_action_time_offset", M, compensation({ actionTime: "2026-12-14T09:59:00+07:00" }), { hk: [added()] });
  add("comp_action_time_date", M, compensation({ actionTime: "2026-12-14" }), { hk: [added()] });
  add("comp_action_time_local", M, compensation({ actionTime: "2026-12-14 09:59:00" }), { hk: [added()] });
  add("comp_action_time_micro", M, compensation({ actionTime: "2026-12-14T02:59:00.123456Z" }), { hk: [added()] });
  add("comp_action_time_invalid", M, compensation({ actionTime: "hôm qua" }));
  add("comp_action_time_long", M, compensation({ actionTime: `2026-12-14T02:59:00.${"0".repeat(30)}Z` }));
  add("comp_action_time_number", M, compensation({ actionTime: NOW }));
  // Giờ hợp lệ với Date của JavaScript nhưng ngoài khoảng Timestamp của Firestore (năm 1–9999).
  add("comp_action_time_far_future", M, compensation({ actionTime: "+275760-09-13T00:00:00.000Z" }));
  add("comp_action_time_far_future_viewer", M, compensation({ actionTime: "+275760-09-13T00:00:00.000Z" }), {
    uid: "user-2",
  });
  add("comp_action_time_year_zero", M, compensation({ actionTime: "0000-01-01T00:00:00Z" }));
  add("comp_reason_short", M, compensation({ reason: " Lỗi " }));
  add("comp_reason_emoji", M, compensation({ reason: "🎮🎮🎮" }), { hk: [added()] });
  add("comp_reason_long", M, compensation({ reason: "x".repeat(501) }));
  add("comp_amount_zero", M, compensation({ amount: 0 }));
  add("comp_amount_fraction", M, compensation({ amount: 1.5 }));
  add("comp_amount_too_large", M, compensation({ amount: -10_000_001 }));
  add("comp_amount_largest", M, compensation({ amount: 10_000_000 }), { hk: [added(10_000_000)] });
  add("comp_amount_text", M, compensation({ amount: "10" }));
  add("comp_member_name_missing", M, without(compensation(), "memberName"));
  add("comp_member_code_symbols", M, compensation({ memberCode: "CARD 1" }));
  add("comp_member_code_empty", M, compensation({ memberCode: "" }), { hk: [added()] });
  add("comp_uid_missing", M, without(compensation(), "uid"));
  add("comp_shop_text", M, compensation({ shopId: "101" }));
  add("comp_other_shop", M, compensation({ shopId: OTHER_SHOP }), { hk: [added()] });
  add("comp_shop_not_configured", M, compensation(), { shopId: null, hk: [added()] });
  add("comp_viewer", M, compensation(), { uid: "user-2" });
  add("comp_permission_text", M, compensation(), { uid: "user-8" });
  add("comp_store_admin", M, compensation(), { uid: "user-10", hk: [added()] });
  add("comp_global_permission", M, compensation(), { uid: "user-11", hk: [added()] });
  add("comp_admin", M, compensation(), { uid: "user-4", hk: [added()] });
  add("comp_refused", M, compensation(), { hk: [refused(3001, "Tài khoản không tồn tại")] });
  add("comp_refused_blank", M, compensation(), { hk: [refused(3001, " ")] });
  add("comp_refused_desc", M, compensation(), { hk: [refused(3001, "", { desc: " Thiếu số dư " })] });
  add("comp_refused_code_missing", M, compensation(), { hk: [raw({ success: false, msg: "Lỗi" })] });
  add("comp_refused_code_text", M, compensation(), { hk: [refused("E42", "Lỗi lạ")] });
  add("comp_network", M, compensation(), { hk: [NETWORK] });
  add("comp_timeout", M, compensation(), { hk: [TIMEOUT] });
  add("comp_http_error", M, compensation(), { hk: [reply(503, "", "Service Unavailable")] });
  add("comp_body_reset", M, compensation(), { hk: [BODY_RESET] });
  add("comp_total_text", M, compensation(), { hk: [added("30")] });
  add("comp_total_blank", M, compensation(), { hk: [added("")] });
  add("comp_total_invalid", M, compensation(), { hk: [added("abc")] });
  add("comp_total_missing", M, compensation(), { hk: [ok({}, { msg: "OK" })] });
  add("comp_data_null", M, compensation(), { hk: [ok(null)] });
  add("comp_code_missing", M, compensation(), { hk: [raw({ success: true, data: { totalValue: 1 } })] });
  add("comp_success_text", M, compensation(), { hk: [raw({ success: "true", code: 0, msg: "", data: { totalValue: 1 } })] });
  add("comp_total_infinity", M, compensation(), { hk: [added("Infinity")] });
  // Một bên khác đổi bản ghi nạp bù lúc JPOS chờ 鲸舰: lượt này không được chốt kết quả.
  const record301 = compensationPath(op(301));
  add("comp_changed_during_call_status", M, compensation(), {
    hk: [{ ...added(), during: { [record301]: { status: "SUCCEEDED" } } }],
  });
  add("comp_changed_during_call_attempt", M, compensation(), {
    hk: [{ ...added(), during: { [record301]: { attempt_count: 7 } } }],
  });
  add("comp_deleted_during_call", M, compensation(), { hk: [{ ...added(), during: { [record301]: null } }] });
  add("mock_comp", M, compensation(), { mock: true });
  add("mock_comp_deduct", M, compensation({ amount: -5, storedCategory: 1 }), { mock: true });
}

/** Mã thao tác đã có bản ghi: nền `compensated` (nạp bù xong), sửa trạng thái bản ghi. */
function existingCompensationCalls(add) {
  const M = "compensateMemberBalance";
  add("comp_replay_succeeded", M, compensation(), { base: "compensated" });
  add("comp_replay_other_amount", M, compensation({ amount: 11 }), { base: "compensated" });
  add("comp_replay_other_reason", M, compensation({ reason: "Máy số 4 nuốt lượt chơi" }), { base: "compensated" });
  add("comp_replay_other_device", M, compensation(), { base: "compensated", device: DEVICE_SECOND });
  add("comp_replay_other_user", M, compensation(), { base: "compensated", uid: "user-4" });
  add("comp_replay_other_member_code", M, compensation({ memberCode: "CARD-AN-2" }), { base: "compensated" });
  add("comp_replay_other_action_time", M, compensation({ actionTime: iso(NOW) }), { base: "compensated" });
  const stored = () => clone(BASES.compensated[compensationPath(op(301))]);
  const recordOf = (overrides) => ({ set: { [compensationPath(op(301))]: { ...stored(), ...overrides } } });
  const processing = (minutes) => recordOf({
    status: "PROCESSING", completed_at: null, remote_code: null, remote_message: null, remote_total_value: null,
    updated_at: { $timestamp: iso(NOW - minutes * MINUTE_MS) },
  });
  add("comp_processing_recent", M, compensation(), { base: "compensated", ...processing(1) });
  // Phần mili giây của updated_at, completed_at được tính.
  add("comp_processing_recent_ms", M, compensation(), {
    base: "compensated", ...recordOf({
      status: "PROCESSING", completed_at: null, updated_at: { $timestamp: iso(NOW - 2 * MINUTE_MS + 999) },
    }),
  });
  add("comp_replay_completed_ms", M, compensation(), {
    base: "compensated", ...recordOf({ completed_at: { $timestamp: iso(NOW - 877) } }),
  });
  add("comp_reuse_other_warehouse", M, compensation(), { base: "compensated", ...recordOf({ warehouse_id: OTHER_WAREHOUSE }) });
  add("comp_reuse_other_shop", M, compensation(), { base: "compensated", ...recordOf({ shop_id: OTHER_SHOP }) });
  add("comp_reuse_other_member", M, compensation(), { base: "compensated", ...recordOf({ member_uid: CHI }) });
  add("comp_reuse_other_category", M, compensation(), { base: "compensated", ...recordOf({ stored_category: 4 }) });
  add("comp_processing_stale", M, compensation(), { base: "compensated", ...processing(3), hk: [added(26)] });
  add("comp_processing_two_minutes", M, compensation(), { base: "compensated", ...processing(2), hk: [added(26)] });
  add("comp_processing_updated_text", M, compensation(), {
    base: "compensated", ...recordOf({ status: "PROCESSING", updated_at: iso(NOW) }), hk: [added(26)],
  });
  add("comp_failed_retry", M, compensation(), {
    base: "compensated", ...recordOf({ status: "FAILED", completed_at: null, remote_code: 3001 }), hk: [added(26)],
  });
  add("comp_unknown_retry", M, compensation(), {
    base: "compensated", ...recordOf({ status: "UNKNOWN", completed_at: null, attempt_count: 2 }),
    hk: [refused(3001, "Tài khoản bị khóa")],
  });
  add("comp_unknown_retry_network", M, compensation(), {
    base: "compensated", ...recordOf({ status: "UNKNOWN", completed_at: null }), hk: [NETWORK],
  });
}

// ---------- Bán gói ----------

function prepareCalls(add) {
  const P = "prepareMemberPackageOrder";
  const vietnam = (overrides) => ({ set: { [VIETNAM_PKG]: { ...baseState()[VIETNAM_PKG], ...overrides } } });
  const vnSale = (overrides = {}) => sale({ goodsId: PKG_VN, quotedPrice: 120000, ...overrides });
  const vnReplies = () => packageReplies(PKG_VN);
  add("prepare_new", P, sale(), { hk: packageReplies() });
  add("prepare_new_quote_ignored", P, sale({ quotedPrice: 1 }), { hk: packageReplies() });
  add("prepare_new_trimmed_input", P, sale({
    uid: ` ${AN} `, goodsId: ` ${PKG} `,
    member: { ...AN_BUYER, uid: ` ${AN}`, fullName: " Nguyễn Văn An ", memberCode: "  ", levelName: " Bạc " },
  }), { hk: packageReplies() });
  add("prepare_member_code_null", P, sale({ member: { ...AN_BUYER, memberCode: null } }), { hk: packageReplies() });
  add("prepare_vn", P, vnSale(), { hk: vnReplies() });
  add("prepare_vn_quote_missing", P, vnSale({ quotedPrice: undefined }), { hk: vnReplies() });
  add("prepare_vn_quote_changed", P, vnSale({ quotedPrice: 100000 }), { hk: vnReplies() });
  add("prepare_vn_blocked", P, vnSale(), { ...vietnam({ send_sale_to_hk: false }), hk: vnReplies() });
  add("prepare_vn_price_zero", P, vnSale({ quotedPrice: 0 }), { ...vietnam({ selling_price_vnd: 0 }), hk: vnReplies() });
  add("prepare_vn_not_effective", P, vnSale(), { ...vietnam({ effective_date: "2026-12-15" }), hk: vnReplies() });
  add("prepare_vn_vat_kct", P, vnSale(), { ...vietnam({ vat_rate: "KCT" }), hk: vnReplies() });
  add("prepare_vn_vat_ten", P, vnSale({ quotedPrice: 99999 }), {
    ...vietnam({ vat_rate: "10%", selling_price_vnd: 99999 }), hk: vnReplies(),
  });
  add("prepare_vn_price_text", P, vnSale(), { ...vietnam({ selling_price_vnd: "120000" }), hk: vnReplies() });
  add("prepare_vn_store_disabled", P, vnSale(), {
    set: { [VIETNAM_STORE]: { enabled: false, member_packages_enabled: true } }, hk: vnReplies(),
  });
  add("prepare_vn_member_packages_off", P, vnSale(), {
    set: { [VIETNAM_STORE]: { enabled: true, member_packages_enabled: "true" } }, hk: vnReplies(),
  });
  add("prepare_vn_category_two", P, vnSale(), {
    hk: [catalog([listItem(PKG_VN, { category: 2 })]), accounts(), detail(PKG_VN), precalc()],
  });
  add("prepare_category_from_detail", P, sale(), {
    hk: [catalog([listItem(PKG, { category: undefined })]), accounts(), detail(PKG, { category: 6 }), precalc()],
  });
  add("prepare_category_text", P, vnSale(), {
    hk: [catalog([listItem(PKG_VN, { category: "1" })]), accounts(), detail(PKG_VN), precalc()],
  });
  add("prepare_lucky_disabled", P, sale(), {
    set: { [LUCKY_PATH]: { enabled: false, packageTicketCounts: { [PKG]: 2 } } }, hk: packageReplies(),
  });
  add("prepare_lucky_missing", P, sale(), { set: { [LUCKY_PATH]: null }, hk: packageReplies() });
  add("prepare_lucky_counts_missing", P, sale(), { set: { [LUCKY_PATH]: { enabled: true } }, hk: packageReplies() });
  add("prepare_lucky_count_text", P, sale(), {
    set: { [LUCKY_PATH]: { enabled: true, packageTicketCounts: { [PKG]: "2" } } }, hk: packageReplies(),
  });
  add("prepare_lucky_category_three", P, sale(), {
    hk: [catalog([listItem(PKG, { category: 3 })]), accounts(), detail(PKG), precalc()],
  });
  add("prepare_list_refused", P, sale(), { hk: [refused(5001, "Hệ thống bận"), accounts()] });
  add("prepare_list_refused_blank", P, sale(), { hk: [refused(5001, " "), accounts()] });
  add("prepare_list_network", P, sale(), { hk: [NETWORK, accounts()] });
  add("prepare_accounts_network", P, sale(), { hk: [catalog(), NETWORK] });
  add("prepare_both_network", P, sale(), { hk: [NETWORK, NETWORK] });
  add("prepare_list_refused_accounts_network", P, sale(), { hk: [refused(5001, "Hệ thống bận"), NETWORK] });
  add("prepare_accounts_refused", P, sale(), { hk: [catalog(), refused(5002, "Không có quyền")] });
  add("prepare_accounts_success_false", P, sale(), {
    hk: [catalog(), raw({ success: false, code: 5002, msg: "Không có quyền", data: ACCOUNTS })],
  });
  add("prepare_vietnam_settings_missing", P, sale(), { set: { [VIETNAM_STORE]: null }, hk: packageReplies() });
  add("prepare_catalog_both_keys", P, sale(), {
    hk: [ok({ items: [listItem("pkg-other")], goodsItems: [listItem(PKG)] }), accounts(), detail(PKG), precalc()],
  });
  add("prepare_accounts_not_array", P, sale(), { hk: [catalog(), ok({ items: ACCOUNTS })] });
  add("prepare_accounts_entry_null", P, sale(), { hk: [catalog(), accounts([null])] });
  add("prepare_not_in_catalog", P, sale(), { hk: [catalog([listItem("pkg-other")]), accounts()] });
  add("prepare_catalog_items_key", P, sale(), {
    hk: [ok({ items: [listItem(PKG)] }), accounts(), detail(PKG), precalc()],
  });
  add("prepare_catalog_list_key", P, sale(), { hk: [ok({ list: [listItem(PKG)] }), accounts(), detail(PKG), precalc()] });
  add("prepare_catalog_data_key", P, sale(), { hk: [ok({ data: [listItem(PKG)] }), accounts(), detail(PKG), precalc()] });
  add("prepare_catalog_first_array", P, sale(), {
    hk: [ok({ goodsItems: "x", items: [listItem(PKG)], list: [] }), accounts(), detail(PKG), precalc()],
  });
  add("prepare_catalog_null_data", P, sale(), { hk: [ok(null), accounts()] });
  add("prepare_catalog_goods_padded", P, sale(), {
    hk: [catalog([listItem(` ${PKG} `)]), accounts(), detail(PKG), precalc()],
  });
  add("prepare_catalog_goods_number", P, sale(), { hk: [catalog([{ goodsId: 100 }, listItem(PKG)]), accounts()] });
  add("prepare_catalog_minimal_item", P, sale(), {
    hk: [catalog([{ goodsId: PKG }]), accounts(), detail(PKG, { setMealName: undefined }), precalc()],
  });
  add("prepare_detail_refused", P, sale(), { hk: [catalog(), accounts(), refused(4001, "Gói đã tắt")] });
  add("prepare_detail_no_data", P, sale(), { hk: [catalog(), accounts(), ok(null)] });
  add("prepare_detail_network", P, sale(), { hk: [catalog(), accounts(), NETWORK] });
  add("prepare_detail_http_error", P, sale(), {
    hk: [catalog(), accounts(), reply(500, "oops", "Internal Server Error")],
  });
  add("prepare_detail_no_credits", P, sale(), {
    hk: [catalog(), accounts(), detail(PKG, { amount: 0, giveConfigs: [] })],
  });
  add("prepare_detail_like_mock", P, sale(), { hk: [catalog(), accounts(), detail(PKG, { amount: undefined })] });
  add("prepare_detail_amount_capital", P, sale(), {
    hk: [catalog(), accounts(), detail(PKG, { amount: undefined, Amount: "50", giveConfigs: undefined }), precalc()],
  });
  add("prepare_detail_negative_amount", P, sale(), {
    hk: [catalog(), accounts(), detail(PKG, { amount: -5, Amount: 10 }), precalc()],
  });
  add("prepare_detail_give_configs_object", P, sale(), {
    hk: [catalog(), accounts(), detail(PKG, { giveConfigs: { a: 1 } })],
  });
  add("prepare_detail_give_config_null", P, sale(), {
    hk: [catalog(), accounts(), detail(PKG, { giveConfigs: [null] })],
  });
  add("prepare_detail_tax_fixed", P, sale(), {
    hk: [catalog(), accounts(), detail(PKG, { taxRateType: 2, taxRate: 7407 }), precalc()],
  });
  add("prepare_detail_tax_fixed_large", P, sale(), {
    hk: [catalog(), accounts(), detail(PKG, { taxRateType: "2", taxRate: 200000 }), precalc()],
  });
  add("prepare_detail_tax_derived", P, sale(), {
    hk: [catalog(), accounts(), detail(PKG, { taxRate: undefined, price: 90909, afterTaxPrice: 100000 }), precalc()],
  });
  add("prepare_detail_tax_from_type", P, sale(), {
    hk: [catalog(), accounts(), detail(PKG, { taxRate: undefined, setmealTypeTaxRate: "10" }), precalc(110000)],
  });
  add("prepare_detail_tax_invalid", P, sale(), {
    hk: [catalog(), accounts(), detail(PKG, { taxRateType: 3 }), precalc()],
  });
  add("prepare_detail_tax_negative", P, sale(), {
    hk: [catalog(), accounts(), detail(PKG, { taxRate: -1 }), precalc()],
  });
  add("prepare_precalc_refused", P, sale(), {
    hk: [catalog(), accounts(), detail(PKG), refused(4002, "Không tính được giá")],
  });
  add("prepare_precalc_no_data", P, sale(), { hk: [catalog(), accounts(), detail(PKG), ok(null)] });
  add("prepare_precalc_timeout", P, sale(), { hk: [catalog(), accounts(), detail(PKG), TIMEOUT] });
  add("prepare_precalc_total_missing", P, sale(), {
    hk: [catalog(), accounts(), detail(PKG), precalc(100000, { totalMoney: undefined })],
  });
  add("prepare_precalc_original_missing", P, sale(), {
    hk: [catalog(), accounts(), detail(PKG), precalc(90000, { totalOriginalMoney: undefined, totalDiscountMoney: undefined })],
  });
  add("prepare_precalc_total_text", P, sale(), { hk: [catalog(), accounts(), detail(PKG), precalc("100000")] });
  add("prepare_precalc_total_zero", P, sale(), { hk: [catalog(), accounts(), detail(PKG), precalc(0)] });
  add("prepare_precalc_total_fraction", P, sale(), { hk: [catalog(), accounts(), detail(PKG), precalc(100000.5)] });
  add("prepare_precalc_discount", P, sale(), {
    hk: [catalog(), accounts(), detail(PKG), precalc(90000, { totalOriginalMoney: 100000, totalDiscountMoney: "10000" })],
  });
  add("prepare_order_id_invalid", P, sale({ localOrderId: "ORD-1-ABC" }));
  add("prepare_order_id_lowercase", P, sale({ localOrderId: "ORD-1765681200000-pkg001" }));
  add("prepare_member_missing", P, without(sale(), "member"));
  add("prepare_member_uid_other", P, sale({ member: { ...AN_BUYER, uid: CHI } }));
  add("prepare_member_code_number", P, sale({ member: { ...AN_BUYER, memberCode: 123 } }));
  add("prepare_member_code_missing", P, sale({ member: without(AN_BUYER, "memberCode") }));
  add("prepare_member_level_missing", P, sale({ member: without(AN_BUYER, "levelName") }));
  add("prepare_member_phone_long", P, sale({ member: { ...AN_BUYER, phone: "0".repeat(33) } }));
  add("prepare_goods_slash", P, sale({ goodsId: "pkg/100" }));
  add("prepare_goods_dots", P, sale({ goodsId: ".." }));
  add("prepare_quote_negative", P, sale({ quotedPrice: -1 }));
  add("prepare_quote_fraction", P, sale({ quotedPrice: 1.5 }));
  add("prepare_quote_text", P, sale({ quotedPrice: "100000" }));
  add("prepare_quote_null", P, sale({ quotedPrice: null }));
  add("prepare_shop_zero", P, sale({ shopId: 0 }));
  add("prepare_uid_long", P, sale({ uid: "u".repeat(129), member: { ...AN_BUYER, uid: "u".repeat(129) } }));
  add("prepare_shop_not_configured", P, sale(), { shopId: null, hk: packageReplies() });
  add("prepare_other_shop", P, sale({ shopId: OTHER_SHOP }), { hk: packageReplies() });
  add("prepare_admin", P, sale(), { uid: "user-4", hk: packageReplies() });
  add("prepare_chi", P, sale({ uid: CHI, member: CHI_BUYER, localOrderId: orderId(5) }), { hk: packageReplies() });
  add("mock_prepare", P, sale({ goodsId: "mock-member-package" }), { mock: true });
  add("mock_prepare_other_goods", P, sale(), { mock: true });
}

/** Đơn gói đã có: nền `drafts` (đơn nháp 1 giá 鲸舰, đơn nháp 2 giá Việt Nam), `sold` (thêm đơn 3 đã chốt). */
function existingPrepareCalls(add) {
  const P = "prepareMemberPackageOrder";
  const draftOf = (number) => clone(BASES.drafts[orderPath(orderId(number))]);
  const draft = (number, overrides) => ({
    base: "drafts", set: { [orderPath(orderId(number))]: { ...draftOf(number), ...overrides } },
  });
  const atDrafts = (options = {}) => ({ base: "drafts", ...options });
  add("prepare_existing", P, sale(), atDrafts({ hk: packageReplies() }));
  add("prepare_existing_other_user", P, sale(), atDrafts({ uid: "user-4", hk: packageReplies() }));
  add("prepare_existing_other_goods", P, sale({ goodsId: PKG_VN, quotedPrice: 120000 }), atDrafts({
    hk: packageReplies(PKG_VN),
  }));
  add("prepare_existing_other_member", P, sale({ uid: CHI, member: CHI_BUYER }), atDrafts({ hk: packageReplies() }));
  add("prepare_existing_other_store_order", P, sale(), {
    ...draft(1, { warehouseId: OTHER_WAREHOUSE }), hk: packageReplies(),
  });
  add("prepare_existing_vn", P, sale({ localOrderId: orderId(2), goodsId: PKG_VN, quotedPrice: 120000 }), atDrafts({
    hk: packageReplies(PKG_VN),
  }));
  add("prepare_existing_vn_quote_missing", P, sale({ localOrderId: orderId(2), goodsId: PKG_VN }), atDrafts({
    hk: packageReplies(PKG_VN),
  }));
  add("prepare_existing_vn_price_changed", P, sale({ localOrderId: orderId(2), goodsId: PKG_VN, quotedPrice: 130000 }), {
    base: "drafts", set: { [VIETNAM_PKG]: { ...baseState()[VIETNAM_PKG], selling_price_vnd: 130000, version: 4 } },
    hk: packageReplies(PKG_VN),
  });
  add("prepare_existing_without_member", P, sale(), {
    ...draft(1, { member: null }), hk: packageReplies(),
  });
  const withoutLucky = draftOf(1);
  delete withoutLucky.items[0].luckyDrawTicketsPerUnit;
  add("prepare_existing_without_lucky", P, sale(), {
    base: "drafts", set: { [orderPath(orderId(1))]: withoutLucky }, hk: packageReplies(),
  });
  add("prepare_existing_without_lucky_or_update", P, sale(), {
    base: "drafts", set: { [orderPath(orderId(1))]: without(withoutLucky, "updatedAt") }, hk: packageReplies(),
  });
  add("prepare_existing_paid", P, sale(), { ...draft(1, { status: "LOCAL_PAID" }), hk: packageReplies() });
  add("prepare_existing_vn_paid", P, sale({ localOrderId: orderId(2), goodsId: PKG_VN, quotedPrice: 1 }), {
    ...draft(2, { status: "LOCAL_PAID" }), hk: packageReplies(PKG_VN),
  });
  add("prepare_existing_normal_order", P, sale(), { ...draft(1, { orderKind: "STANDARD" }), hk: packageReplies() });
  add("prepare_existing_two_items", P, sale(), {
    ...draft(1, { items: [draftOf(1).items[0], draftOf(1).items[0]] }), hk: packageReplies(),
  });
  // Dòng hàng là map có "0", "length": qua được kiểm đơn, rồi `items.map` lỗi.
  add("prepare_existing_items_map", P, sale(), {
    ...draft(1, { member: null, items: { 0: draftOf(1).items[0], length: 1 } }), hk: packageReplies(),
  });
  add("prepare_existing_other_shop_order", P, sale(), { ...draft(1, { shopId: OTHER_SHOP }), hk: packageReplies() });
  add("prepare_existing_vn_without_prices", P, sale({ localOrderId: orderId(2), goodsId: PKG_VN, quotedPrice: 120000 }), {
    ...draft(2, { items: [without(draftOf(2).items[0], "unitPriceBeforeTax", "taxRate")] }), hk: packageReplies(PKG_VN),
  });
  add("prepare_existing_synced", P, sale({ localOrderId: orderId(3) }), { base: "sold", hk: packageReplies() });
}

function cashCalls(add) {
  const C = "sellMemberPackageCash";
  const full = (extra = syncReplies()) => [...packageReplies(), ...extra];
  add("cash_new", C, sale(), { hk: full() });
  add("cash_vn", C, sale({ goodsId: PKG_VN, quotedPrice: 120000 }), {
    hk: [...packageReplies(PKG_VN), created({ actualPayment: 120000 }), UNPAID, payDone(), PAID],
  });
  add("cash_lucky_tickets", C, sale({ localOrderId: orderId(6) }), { hk: full() });
  add("cash_paid_at_query", C, sale(), { hk: full([created(), PAID]) });
  add("cash_payment_record_missing", C, sale(), { hk: full([created(), NO_PAYMENT_RECORD, payDone(), PAID]) });
  add("cash_query_failed_status", C, sale(), { hk: full([created(), payStatus(3, "支付失败"), payDone(), PAID]) });
  add("cash_query_status_text", C, sale(), { hk: full([created(), payStatus("0", "待支付"), payDone(), PAID]) });
  add("cash_query_unexpected_status", C, sale(), { hk: full([created(), payStatus(1, "支付中")]) });
  add("cash_query_refused_other", C, sale(), { hk: full([created(), refused(2001, "Lỗi khác")]) });
  add("cash_query_network", C, sale(), { hk: full([created(), NETWORK]) });
  add("cash_pay_refused_but_paid", C, sale(), {
    hk: full([created(), UNPAID, refused(3001, "Đơn đã thanh toán"), PAID]),
  });
  add("cash_pay_refused", C, sale(), { hk: full([created(), UNPAID, refused(3001, "Số tiền sai"), UNPAID]) });
  add("cash_pay_refused_blank", C, sale(), { hk: full([created(), UNPAID, refused(3001, ""), UNPAID]) });
  add("cash_pay_network", C, sale(), { hk: full([created(), UNPAID, NETWORK]) });
  add("cash_second_query_unpaid", C, sale(), { hk: full([created(), UNPAID, payDone(), payStatus(1, "支付中")]) });
  add("cash_second_query_refused", C, sale(), {
    hk: full([created(), UNPAID, payDone(), refused(2002, "Lỗi truy vấn")]),
  });
  add("cash_second_query_desc_number", C, sale(), { hk: full([created(), UNPAID, payDone(), payStatus(1, 7)]) });
  add("cash_second_query_network", C, sale(), { hk: full([created(), UNPAID, payDone(), NETWORK]) });
  add("cash_create_refused", C, sale(), { hk: full([refused(4001, "Gói đã hết hạn")]) });
  add("cash_create_refused_blank", C, sale(), { hk: full([refused(4001, "")]) });
  add("cash_create_no_number", C, sale(), { hk: full([ok({ totalAmount: 1 })]) });
  add("cash_create_number_not_text", C, sale(), { hk: full([created({ orderNumber: 123 })]) });
  add("cash_create_network", C, sale(), { hk: full([NETWORK]) });
  add("cash_create_timeout", C, sale(), { hk: full([TIMEOUT]) });
  add("cash_create_actual_text", C, sale(), { hk: full([created({ actualPayment: "100000" }), UNPAID, payDone(), PAID]) });
  add("cash_create_actual_missing", C, sale(), {
    hk: full([created({ actualPayment: undefined }), UNPAID, payDone(), PAID]),
  });
  add("cash_create_actual_zero", C, sale(), { hk: full([created({ actualPayment: 0 }), UNPAID, payDone(), PAID]) });
  add("cash_prepare_failed", C, sale(), { hk: [refused(5001, "Hệ thống bận"), accounts()] });
  add("cash_order_id_invalid", C, sale({ localOrderId: "x" }));
  add("cash_user_other_store", C, sale(), { uid: "user-3", hk: packageReplies() });
  add("mock_cash", C, sale({ goodsId: "mock-member-package" }), { mock: true });
}

function existingCashCalls(add) {
  const C = "sellMemberPackageCash";
  const draftOf = (number) => clone(BASES.drafts[orderPath(orderId(number))]);
  const draft = (number, overrides) => ({ [orderPath(orderId(number))]: { ...draftOf(number), ...overrides } });
  add("cash_existing_draft", C, sale(), { base: "drafts", hk: [...packageReplies(), ...syncReplies()] });
  add("cash_existing_vn_draft", C, sale({ localOrderId: orderId(2), goodsId: PKG_VN, quotedPrice: 120000 }), {
    base: "drafts", hk: [...packageReplies(PKG_VN), created({ actualPayment: 120000 }), UNPAID, payDone(), PAID],
  });
  add("cash_existing_paid", C, sale(), {
    base: "drafts",
    set: draft(1, { status: "LOCAL_PAID", paidAt: iso(NOW - MINUTE_MS), updatedAt: iso(NOW - MINUTE_MS) }),
    hk: [...packageReplies(), ...syncReplies()],
  });
  add("cash_existing_synced", C, sale({ localOrderId: orderId(3) }), { base: "sold", hk: packageReplies() });
  add("cash_existing_syncing", C, sale(), {
    base: "drafts", set: draft(1, { status: "SYNCING", syncStatus: "SYNCING" }), hk: packageReplies(),
  });
  add("cash_existing_payment_session", C, sale(), {
    base: "drafts",
    set: draft(1, { paymentDetails: { attempts: [{ attemptId: "a-1", status: "PENDING", paymentLinkId: "pl-1" }] } }),
    hk: packageReplies(),
  });
  add("cash_existing_payment_expired", C, sale(), {
    base: "drafts",
    set: draft(1, { paymentDetails: { attempts: [{ attemptId: "a-1", status: "EXPIRED", paymentLinkId: "pl-1" }] } }),
    hk: [...packageReplies(), ...syncReplies()],
  });
  add("cash_existing_manual_transfer", C, sale(), {
    base: "drafts", set: draft(1, { fixedTransferDetails: { status: "AWAITING_MANUAL_CONFIRMATION" } }),
    hk: packageReplies(),
  });
  add("cash_existing_other_user", C, sale(), { base: "drafts", uid: "user-4", hk: packageReplies() });
  add("cash_existing_vn_quote_changed", C, sale({ localOrderId: orderId(2), goodsId: PKG_VN, quotedPrice: 1 }), {
    base: "drafts", hk: packageReplies(PKG_VN),
  });
  add("cash_existing_payment_name_other", C, sale(), {
    base: "drafts", set: draft(1, { paymentMethodName: "Khác" }), hk: [...packageReplies(), ...syncReplies()],
  });
  add("cash_existing_without_member", C, sale(), {
    base: "drafts", set: draft(1, { member: null }), hk: [...packageReplies(), ...syncReplies()],
  });
}

function finalizeCalls(add) {
  const F = "finalizeMemberPackageSale";
  const draftDoc = () => clone(BASES.drafts[orderPath(orderId(1))]);
  const paidAt = iso(NOW - 5 * MINUTE_MS);
  const id = orderId(11);
  const order = (overrides = {}) => ({
    ...draftDoc(), localOrderId: id, status: "LOCAL_PAID", paidAt, updatedAt: paidAt, ...overrides,
  });
  const at = (overrides, options = {}) => ({ set: { [orderPath(id)]: order(overrides) }, ...options });
  const failed = (overrides = {}) => order({
    status: "SYNC_FAILED", syncStatus: "SYNC_FAILED", hkOrderNumber: HK_ORDER, remoteActualPayment: 100000,
    sync: { retryCount: 1, lastError: WAIT, syncedAt: null }, ...overrides,
  });
  const atFailed = (overrides, options = {}) => ({ set: { [orderPath(id)]: failed(overrides) }, ...options });
  add("finalize_paid", F, finalize(id), at({}, { hk: syncReplies() }));
  add("finalize_paid_at_query", F, finalize(id), at({}, { hk: [created(), PAID] }));
  add("finalize_failed_wait_first_payment", F, finalize(id), atFailed({}, { hk: [NO_PAYMENT_RECORD, payDone(), PAID] }));
  add("finalize_failed_attempted", F, finalize(id), atFailed({ remotePaymentAttemptedAt: iso(NOW - 4 * MINUTE_MS) }, {
    hk: [NO_PAYMENT_RECORD],
  }));
  add("finalize_failed_other_error", F, finalize(id), atFailed({
    sync: { retryCount: 1, lastError: "Không thể kết nối OpenAPI: fetch failed", syncedAt: null },
  }, { hk: [NO_PAYMENT_RECORD] }));
  add("finalize_failed_unpaid", F, finalize(id), atFailed({}, { hk: [UNPAID, payDone(), PAID] }));
  add("finalize_numbered_paid", F, finalize(id), at({ hkOrderNumber: HK_ORDER }, { hk: [PAID] }));
  add("finalize_numbered_amount", F, finalize(id), at({ hkOrderNumber: HK_ORDER, remoteActualPayment: 99000 }, {
    hk: [UNPAID, payDone(), PAID],
  }));
  add("finalize_numbered_amount_text", F, finalize(id), at({ hkOrderNumber: HK_ORDER, remoteActualPayment: "99000" }, {
    hk: [UNPAID, payDone(), PAID],
  }));
  add("finalize_syncing", F, finalize(id), at({ status: "SYNCING", syncStatus: "SYNCING" }));
  add("finalize_success", F, finalize(id), at({
    status: "SYNC_SUCCESS", syncStatus: "SYNC_SUCCESS", hkOrderNumber: HK_ORDER,
    sync: { retryCount: 0, lastError: null, syncedAt: iso(NOW - MINUTE_MS) },
  }));
  add("finalize_success_without_sync", F, finalize(id), {
    set: { [orderPath(id)]: without(order({ status: "SYNC_SUCCESS", hkOrderNumber: HK_ORDER }), "sync") },
  });
  add("finalize_draft", F, finalize(id), at({ status: "DRAFT" }));
  add("finalize_cancelled", F, finalize(id), at({ status: "CANCELLED" }));
  add("finalize_sync_cancelled", F, finalize(id), at({ syncStatus: "CANCELLED" }));
  add("finalize_cancel_requested", F, finalize(id), at({ cancellationOperationId: "cancel-op-1" }));
  add("finalize_not_package", F, finalize(id), at({ orderKind: "STANDARD" }));
  add("finalize_without_uid", F, finalize(id), at({ uid: "" }));
  add("finalize_missing", F, finalize(id));
  add("finalize_other_user_store", F, finalize(id), at({}, { uid: "user-3", device: DEVICE_OTHER }));
  add("finalize_creator_other_store", F, finalize(id), at({ createdBy: "user-3" }, {
    uid: "user-3", device: DEVICE_OTHER, hk: syncReplies(),
  }));
  add("finalize_admin", F, finalize(id), at({}, { uid: "user-4", hk: syncReplies() }));
  add("finalize_version_present", F, finalize(id), at({ version: 4 }, { hk: syncReplies() }));
  add("finalize_without_sync_field", F, finalize(id), {
    set: { [orderPath(id)]: without(order(), "sync") }, hk: syncReplies(),
  });
  add("finalize_retry_count_kept", F, finalize(id), at({
    status: "SYNC_FAILED", syncStatus: "SYNC_FAILED", sync: { retryCount: 2, lastError: "Gói đã hết hạn", syncedAt: null },
  }, { hk: syncReplies() }));
  add("finalize_failed_again", F, finalize(id), at({
    status: "SYNC_FAILED", syncStatus: "SYNC_FAILED", sync: { retryCount: 2, lastError: "Gói đã hết hạn", syncedAt: null },
  }, { hk: [refused(4001, "Gói đã hết hạn")] }));
  add("finalize_quantity_two", F, finalize(id), at({ items: [{ ...draftDoc().items[0], quantity: 2 }] }, {
    hk: syncReplies(),
  }));
  add("finalize_without_updated_at", F, finalize(id), {
    set: { [orderPath(id)]: without(order(), "updatedAt") }, hk: syncReplies(),
  });
  add("finalize_order_id_invalid", F, finalize("ORD-1"));
  add("finalize_order_id_padded", F, finalize(` ${id} `), at({}, { hk: syncReplies() }));
  add("finalize_create_refused_with_number", F, finalize(id), at({}, {
    hk: [raw({ success: false, code: 4001, msg: "Lỗi tạo đơn", data: { orderNumber: HK_ORDER } })],
  }));
  add("finalize_pay_status_text_three", F, finalize(id), at({ hkOrderNumber: HK_ORDER }, {
    hk: [payStatus("3", "支付失败"), payDone(), PAID],
  }));
  add("finalize_paid_status_text", F, finalize(id), at({ hkOrderNumber: HK_ORDER }, { hk: [payStatus("2", "已支付")] }));
  add("finalize_paid_but_refused", F, finalize(id), at({ hkOrderNumber: HK_ORDER }, {
    hk: [raw({ success: false, code: 1, msg: "Lỗi", data: { orderNumber: HK_ORDER, payStatus: 2 } })],
  }));
  add("finalize_payable_but_refused", F, finalize(id), at({ hkOrderNumber: HK_ORDER }, {
    hk: [raw({ success: false, code: 1, msg: "Lỗi", data: { orderNumber: HK_ORDER, payStatus: 0 } })],
  }));
  add("finalize_query_message_number", F, finalize(id), atFailed({}, {
    hk: [raw({ success: false, code: 2001, msg: 5, data: null })],
  }));
  // Dòng hàng không phải mảng: lỗi lúc dựng yêu cầu tạo đơn, chưa gửi 鲸舰.
  add("finalize_items_not_array", F, finalize(id), at({ items: { 0: draftDoc().items[0] } }));
  add("mock_finalize", F, finalize(id), at({}, { mock: true }));
  add("mock_finalize_numbered", F, finalize(id), at({ hkOrderNumber: "HK-MOCK-1" }, { mock: true }));
}

function baseCalls() {
  const cases = [];
  const add = (...args) => cases.push(call(...args));
  frameCalls(add);
  registrationCalls(add);
  compensationCalls(add);
  prepareCalls(add);
  cashCalls(add);
  return cases;
}

/** Trạng thái thật do các lần gọi để lại: đăng ký xong, đăng ký mất câu trả lời, nạp bù xong, hai đơn nháp, một đơn đã chốt. */
async function buildStates(run) {
  BASES.registered = await run(call("setup_register", "registerMember", register(), { hk: [joined()] }));
  BASES.in_flight = await run(call("setup_register_lost", "registerMember", register(), { hk: [NETWORK] }));
  BASES.compensated = await run(call("setup_compensation", "compensateMemberBalance", compensation(), {
    hk: [added()],
  }));
  BASES.drafts = await run(call("setup_prepare", "prepareMemberPackageOrder", sale(), { hk: packageReplies() }));
  BASES.drafts = await run(call(
    "setup_prepare_vn",
    "prepareMemberPackageOrder",
    sale({ localOrderId: orderId(2), goodsId: PKG_VN, quotedPrice: 120000 }),
    { base: "drafts", hk: packageReplies(PKG_VN) },
  ));
  BASES.sold = await run(call("setup_cash", "sellMemberPackageCash", sale({ localOrderId: orderId(3) }), {
    base: "drafts", hk: [...packageReplies(), ...syncReplies()],
  }));
}

function derivedCalls() {
  const cases = [];
  const add = (...args) => cases.push(call(...args));
  resumeCalls(add);
  existingCompensationCalls(add);
  existingPrepareCalls(add);
  existingCashCalls(add);
  finalizeCalls(add);
  return cases;
}

// ---------- Bảng luật thuần ----------

function ruleCases() {
  const registrationInputs = [
    register(), register({ phone: " (090) 000.0001 " }), register({ phone: "+84900000001" }), register({ phone: "0900" }),
    register({ phone: 900000001 }), register({ fullName: "x".repeat(121) }), register({ fullName: "x".repeat(120) }),
    register({ fullName: 5 }), register({ memberCode: "" }), register({ memberCode: "  CARD_1-a  " }),
    register({ memberCode: "C".repeat(64) }), register({ memberCode: "CARD#1" }), register({ memberCode: 7 }),
    register({ gender: ["MALE"] }), register({ gender: "OTHER" }), register({ gender: undefined }),
    register({ birthDate: "1995-5-6" }), register({ birthDate: "2026-12-14" }), register({ birthDate: "2026-12-15" }),
    register({ birthDate: null }), register({ email: "  A@B.CO  " }), register({ email: "a b@c.d" }),
    register({ email: `${"x".repeat(250)}@a.bc` }), register({ shopId: 1.5 }), register({ shopId: -1 }),
    register({ shopId: 1e21 }), register({ warehouseId: "  " }), register({ warehouseId: "w".repeat(129) }),
    without(register(), "phone"), null, [], "text", {},
  ];
  const compensationInputs = [
    compensation(), compensation({ operationId: " 00000000-0000-4000-8000-000000000301 " }),
    compensation({ operationId: "00000000-0000-4000-c000-000000000301" }),
    compensation({ operationId: "00000000-0000-0000-8000-000000000301" }),
    compensation({ operationId: "g0000000-0000-4000-8000-000000000301" }), compensation({ operationId: 301 }),
    compensation({ actionTime: "2026-12-14T09:59:00+0700" }), compensation({ actionTime: "2026-12-14T09:59" }),
    compensation({ actionTime: "2026-12-14T09:59:00.5Z" }), compensation({ actionTime: "2026" }),
    compensation({ actionTime: "2026-12" }), compensation({ actionTime: "2026/12/14" }),
    compensation({ actionTime: " 2026-12-14 09:59 " }), compensation({ actionTime: "2026-13-01" }),
    compensation({ actionTime: "2026-02-30" }), compensation({ actionTime: "2026-12-14T24:00:00Z" }),
    compensation({ actionTime: "2026-12-14T25:00:00Z" }), compensation({ actionTime: "" }),
    compensation({ reason: "12345" }), compensation({ reason: "1234" }), compensation({ reason: " 1234 5 " }),
    compensation({ reason: "😀😀😀" }), compensation({ reason: "😀😀" }), compensation({ reason: 12345 }),
    compensation({ storedCategory: "6" }), compensation({ storedCategory: "x" }), compensation({ storedCategory: true }),
    compensation({ storedCategory: [4] }), compensation({ storedCategory: 4.0 }),
    compensation({ amount: 10_000_000 }), compensation({ amount: -10_000_000 }), compensation({ amount: 10_000_001 }),
    compensation({ amount: true }), compensation({ memberCode: "  CARD-1  " }), compensation({ memberCode: null }),
    compensation({ memberCode: "C".repeat(65) }), compensation({ memberName: "x".repeat(121) }),
    compensation({ uid: "u".repeat(129) }), compensation({ shopId: 0 }), compensation({ warehouseId: "" }),
    without(compensation(), "operationId"), without(compensation(), "actionTime"), without(compensation(), "reason"),
    null, [],
    compensation({ operationId: "x".repeat(65) }), compensation({ actionTime: `2026-12-14T02:59:00.${"0".repeat(20)}Z` }),
    compensation({ actionTime: `2026-12-14T02:59:00.${"0".repeat(19)}Z` }), compensation({ storedCategory: 5 }),
    without(compensation({ memberCode: "CARD 1" }), "uid"), compensation({ shopId: "abc", operationId: "x" }),
  ];
  const saleInputs = [
    sale(), sale({ quotedPrice: 0 }), sale({ quotedPrice: Number.MAX_SAFE_INTEGER }),
    sale({ quotedPrice: Number.MAX_SAFE_INTEGER + 1 }), sale({ quotedPrice: -0 }), sale({ quotedPrice: NaN }),
    sale({ quotedPrice: undefined }), sale({ localOrderId: " ORD-1765681200000-PKG001 " }),
    sale({ localOrderId: "ORD-176568120-PKG001" }), sale({ localOrderId: "ORD-17656812000000-PKG001" }),
    sale({ localOrderId: "ORD-1765681200000-PKG01" }), sale({ goodsId: " . " }), sale({ goodsId: "g".repeat(129) }),
    sale({ goodsId: 100 }), sale({ member: [] }), sale({ member: "AN" }), sale({ member: null }),
    sale({ member: { ...AN_BUYER, uid: ` ${AN} ` } }), sale({ member: { ...AN_BUYER, memberCode: " " } }),
    sale({ member: { ...AN_BUYER, memberCode: "c".repeat(129) } }), sale({ member: { ...AN_BUYER, fullName: " " } }),
    sale({ member: { ...AN_BUYER, fullName: "x".repeat(121) } }), sale({ member: { ...AN_BUYER, phone: 900000011 } }),
    sale({ member: { ...AN_BUYER, levelName: "" } }), sale({ member: { ...AN_BUYER, levelName: "l".repeat(121) } }),
    sale({ member: { ...AN_BUYER, extra: "bỏ" } }), sale({ shopId: "101" }), sale({ uid: "" }),
    sale({ warehouseId: 5 }), without(sale(), "localOrderId"), without(sale(), "goodsId"), null, "x",
    sale({ member: { ...AN_BUYER, phone: "  " } }), sale({ warehouseId: "w".repeat(129) }),
    sale({ localOrderId: "x", member: null }),
  ];
  const orderIds = [
    finalize(orderId(1)), finalize(` ${orderId(1)}\n`), finalize("ORD-1765681200000-pkg001"), finalize(""), finalize(5),
    {}, null, [orderId(1)],
  ];
  const accountRows = [
    ACCOUNTS,
    [{ key: " acct-1 ", value: " Tiền ", extendAttr: "1", unit: " VND " }],
    [{ key: "", shopAcctId: "acct-2", extendAttr: 2 }],
    [{ key: null, shopAcctId: undefined, id: "acct-3", extendAttr: 5, name: "Tích lũy" }],
    [{ key: 5, extendAttr: 2 }, { key: "acct-4", extendAttr: "x" }, { key: "acct-5", extendAttr: "" }],
    [{ key: "acct-6", extendAttr: 9 }, { key: "acct-7", extendAttr: 4 }, { key: "acct-8", extendAttr: 6 }],
    [null], [],
  ];
  const detailOf = (overrides = {}) => JSON.parse(detail(PKG, overrides).body).data;
  const details = [
    detailOf(), detailOf({ amount: 0, giveConfigs: [] }), detailOf({ amount: undefined }),
    detailOf({ amount: "", Amount: 3 }), detailOf({ amount: -1, Amount: undefined }), detailOf({ amount: "abc", Amount: 0 }),
    detailOf({ amount: 0, giveConfigs: [{ giveAmount: "2" }] }), detailOf({ amount: 0, giveConfigs: [{ giveAmount: -2 }] }),
    detailOf({ amount: null, giveConfigs: [{ giveAmount: 5 }] }), detailOf({ giveConfigs: null }), {},
    detailOf({ amount: 1, giveConfigs: [{ giveAmount: -2 }] }), detailOf({ amount: "", Amount: 3, giveConfigs: [] }),
  ];
  const mappedAccounts = memberMapper.mapMemberAccounts(ACCOUNTS);
  const precalcOf = (total = 100000, overrides = {}) => JSON.parse(precalc(total, overrides).body).data;
  const packageInputs = [
    { listItem: listItem(PKG), detail: detailOf(), precalculation: precalcOf(), accounts: mappedAccounts },
    { listItem: listItem(PKG), detail: detailOf({ taxRateType: 2, taxRate: 5000 }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: PKG }, detail: detailOf({ taxRate: undefined, price: 0 }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: PKG }, detail: detailOf({ taxRate: undefined, price: 90909, afterTaxPrice: undefined }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: PKG }, detail: detailOf({ taxRate: undefined, setmealTypeTaxRate: "8.123456" }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: PKG }, detail: detailOf({ taxRate: 8.00005 }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: PKG }, detail: detailOf({ taxRateType: "1" }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: PKG }, detail: detailOf({ taxRateType: 0 }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: PKG }, detail: detailOf({ taxRate: -0.5 }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: "  " }, detail: detailOf({ setMealId: " set-1 " }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: undefined }, detail: detailOf({ setMealId: undefined }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: PKG }, detail: detailOf({ amount: 0, giveConfigs: [] }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: PKG }, detail: detailOf(), precalculation: precalcOf("abc"), accounts: [] },
    { listItem: { goodsId: PKG }, detail: detailOf(), precalculation: precalcOf(100000, { totalOriginalMoney: "" }), accounts: [] },
    { listItem: { goodsId: PKG, category: "2", goodsName: 5, remark: null, badge: " NEW " }, detail: detailOf({ category: 6 }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: PKG }, detail: detailOf({ giveConfigs: [{ shopAcctId: 5, giveAmount: 3 }, { shopAcctId: "acct-bonus", giveAmount: "x" }] }), precalculation: precalcOf(), accounts: mappedAccounts },
    { listItem: { goodsId: PKG }, detail: detailOf({ amount: 5, giveConfigs: [{ shopAcctId: "acct-bonus", giveAmount: 3 }, { shopAcctId: "acct-bonus", giveAmount: -2 }] }), precalculation: precalcOf(), accounts: mappedAccounts },
    { listItem: {}, detail: detailOf({ setMealId: "set-2" }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: PKG }, detail: detailOf({ taxRateType: undefined }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: PKG }, detail: detailOf({ taxRate: undefined, price: -100 }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: PKG }, detail: detailOf({ category: undefined }), precalculation: precalcOf(), accounts: [] },
    { listItem: { goodsId: PKG }, detail: detailOf({ giveConfigs: { shopAcctId: "acct-bonus", giveAmount: 3 } }), precalculation: precalcOf(), accounts: [] },
  ];
  const payAmounts = [
    100000, "100000", " 100000 ", "1e5", "007", "+5", "", " ", "abc", 0, "0", -1, 1.5, null,
    Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, true,
  ];
  const MISSING = "Thông tin đặt hàng thanh toán không tồn tại";
  const missingResponses = [
    { success: false, code: 2001, msg: MISSING, data: null }, { success: false, code: "2001", msg: MISSING, data: null },
    { success: false, code: 2001, msg: MISSING, data: {} }, { success: false, code: 2001, msg: MISSING },
    { success: false, code: 2001, msg: MISSING.normalize("NFD"), data: null },
    { success: false, code: 2001, msg: ` ${MISSING} `, data: null },
    { success: false, code: 2001, msg: MISSING.toUpperCase(), data: null },
    { success: false, code: 2001, msg: 5, data: null }, { success: false, code: 2001, msg: null, data: null },
    { success: true, code: 2001, msg: MISSING, data: null }, { success: 0, code: 2001, msg: MISSING, data: null },
  ];
  const phones = [NEW_PHONE, "+84900000001", "0900000000"];
  return {
    registrationInput: registrationInputs.map((input) => ({
      input, ...pure(() => memberPolicy.validateMemberRegistrationInput(input)),
    })),
    // Tên có nửa cặp UTF-16 lẻ: JSON.stringify viết thành "\\udxxx" trước khi băm.
    registrationFingerprint: [
      ...registrationInputs.slice(0, 12), register({ fullName: "Bé \ud83c" }), register({ fullName: "Bé 🌸" }),
    ].map((input) => ({
      input,
      ...pure(() => sha256(JSON.stringify(memberPolicy.validateMemberRegistrationInput(input)))),
    })),
    openId: phones.map((phone) => ({ input: phone, ...pure(() => memberPolicy.createMemberOpenId(phone)) })),
    registrationId: phones.map((phone) => ({
      input: { shopId: SHOP, phone }, ...pure(() => registrationService.registrationId(SHOP, phone)),
    })),
    compensationInput: compensationInputs.map((input) => ({
      input, ...pure(() => memberPolicy.validateMemberCompensationInput(input)),
    })),
    saleInput: saleInputs.map((input) => ({ input, ...pure(() => packagePolicy.validateMemberPackageSaleInput(input)) })),
    orderId: orderIds.map((input) => ({ input, ...pure(() => packagePolicy.validateMemberPackageOrderId(input)) })),
    accounts: accountRows.map((input) => ({ input, ...pure(() => memberMapper.mapMemberAccounts(input)) })),
    playable: details.map((input) => ({ input, ...pure(() => packageService.hasPlayableMemberPackageCredits(input)) })),
    package: packageInputs.map((input) => ({ input, ...pure(() => memberMapper.mapMemberPointPackage(input)) })),
    payAmount: payAmounts.map((input) => ({ input, ...pure(() => hkApi.readRemoteOrderPayAmount(input)) })),
    paymentRecordMissing: missingResponses.map((input) => ({ input, ...pure(() => hkApi.hkPaymentRecordIsMissing(input)) })),
  };
}

// ---------- Chạy ----------

function jposCommit() {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function runCall(scenario, timers) {
  const documents = { ...BASES[scenario.base] };
  for (const [documentPath, data] of Object.entries(scenario.set)) {
    if (data === null) delete documents[documentPath];
    else documents[documentPath] = data;
  }
  await seed(documents);
  const before = await dump();
  process.env.HK_API_BASE_URL = scenario.mock ? "" : HK.baseUrl;
  if (scenario.shopId === null) delete process.env.HK_API_SHOP_ID;
  else process.env.HK_API_SHOP_ID = String(scenario.shopId);
  const script = typeof scenario.hk === "function" ? scenario.hk : null;
  Object.assign(record, {
    seed: scenario.name, script, steps: script ? [] : [...scenario.hk], hk: [], shadow: [], random: {}, problems: [],
    last: before,
  });
  timers.setTime(RealDate.parse(scenario.now));
  record.active = true;
  let expected;
  try {
    expected = await invoke(clone(scenario.data), scenario.uid);
    // Promise.all của JPOS không chờ nhánh còn chạy khi một nhánh lỗi (đọc phiên khi 鲸舰 đã lỗi): chờ các nhánh đó đọc
    // xong trước khi chụp Firestore. Các nhánh này chỉ đọc.
    await new Promise((resolve) => setTimeout(resolve, 40));
  } finally {
    record.active = false;
  }
  if (record.steps.length > 0) record.problems.push(`còn ${record.steps.length} phản hồi 鲸舰 chưa dùng`);
  if (scenario.mock && record.hk.length > 0) record.problems.push("chế độ giả mà vẫn gọi fetch");
  const problems = record.problems.map((problem) => `${scenario.name}: ${problem} -> ${JSON.stringify(expected)}`);
  const after = await dump();
  const entry = {
    name: scenario.name,
    base: scenario.base,
    set: clone(scenario.set),
    now: scenario.now,
    uid: scenario.uid,
    data: clone(scenario.data),
    shop_id: scenario.shopId,
    mock: scenario.mock,
    expected,
    writes: changes(before, after),
    hk: record.hk,
    shadow: record.shadow,
    random: record.random,
  };
  return { entry, after, problems };
}

test("sinh bộ tình huống đăng ký, nạp bù, bán gói thành viên qua backend JJL", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const calls = [];
  const names = new Set();
  const problems = [];
  const run = async (scenario) => {
    if (names.has(scenario.name)) throw new Error(`Trùng tên tình huống ${scenario.name}`);
    names.add(scenario.name);
    const { entry, after, problems: found } = await runCall(scenario, t.mock.timers);
    calls.push(entry);
    problems.push(...found);
    return after;
  };
  for (const scenario of baseCalls()) await run(scenario);
  await buildStates(run);
  for (const scenario of derivedCalls()) await run(scenario);
  t.mock.timers.setTime(NOW);
  if (process.env.POS_MEMBER_WRITE_SCENARIOS_DEBUG) {
    fs.writeFileSync(process.env.POS_MEMBER_WRITE_SCENARIOS_DEBUG, `${calls.map((entry) => JSON.stringify({
      name: entry.name, expected: entry.expected.error ?? entry.expected.result, writes: Object.keys(entry.writes),
      hk: entry.hk.map((item) => `${JSON.parse(item.body).action}:${item.reply.kind}`),
      shadow: entry.shadow.map((item) => item.command.operation), random: entry.random,
    })).join("\n")}\n`, "utf8");
  }
  assert.deepEqual(problems, [], "phản hồi 鲸舰 soạn sẵn không khớp số lần JPOS gọi");
  const rules = ruleCases();

  // Soát nhanh: tình huống chính phải ra đúng như đọc từ code, để bộ sinh hỏng thì biết ngay.
  const byName = Object.fromEntries(calls.map((entry) => [entry.name, entry]));
  const resultOf = (name) => {
    assert.ok(byName[name].expected.result, `${name}: ${JSON.stringify(byName[name].expected)}`);
    return byName[name].expected.result;
  };
  const errorOf = (name) => {
    assert.ok(byName[name].expected.error, `${name}: phải là lỗi`);
    return byName[name].expected.error;
  };
  const actionsOf = (name) => byName[name].hk.map((item) => JSON.parse(item.body).action);
  const envelopeOf = (name, index) => JSON.parse(byName[name].hk[index].body);
  const bodyOf = (name, index) => JSON.parse(envelopeOf(name, index).body);
  const written = (name) => Object.keys(byName[name].writes);
  const shadowOf = (name) => byName[name].shadow.map((item) => item.command.operation);
  const newIntent = intentPath(regId(NEW_PHONE));

  assert.deepEqual(actionsOf("register_new"), ["member_join"]);
  assert.equal(envelopeOf("register_new", 0).version, "10.11.8");
  assert.deepEqual(bodyOf("register_new", 0), {
    openId: sha256(`jpos-member:${NEW_PHONE}`).slice(0, 28), phone: NEW_PHONE, realName: "Trần Thị Bé",
  });
  assert.equal(byName.register_new.hk[0].timeout, 45_000);
  assert.deepEqual(written("register_new"), [
    newIntent, `${newIntent}/attempts/${byName.register_new.random.lease[0]}`, memberPath(NEW_UID),
  ]);
  assert.equal(byName.register_new.writes[newIntent].state, "COMPLETED");
  assert.equal(resultOf("register_new").member.uid, NEW_UID);
  assert.equal(resultOf("register_new").registrationId, regId(NEW_PHONE));
  assert.equal(byName.register_without_operation_id.random.operation.length, 1);
  assert.equal(errorOf("register_hk_network").status, "UNAVAILABLE");
  assert.equal(errorOf("register_hk_network").message, "fetch failed Vui lòng thử lại với cùng thông tin đăng ký.");
  assert.equal(errorOf("register_hk_network").details.recoverable, true);
  assert.equal(byName.register_hk_network.writes[newIntent].state, "HK_IN_FLIGHT");
  assert.equal(errorOf("register_hk_uid_number").message, "_b.trim is not a function Vui lòng thử lại với cùng thông tin đăng ký.");
  assert.equal(errorOf("register_phone_has_member").status, "ALREADY_EXISTS");
  assert.equal(errorOf("register_repeat_other_info").status, "FAILED_PRECONDITION");
  assert.deepEqual(written("register_repeat_completed"), []);
  assert.deepEqual(actionsOf("resume_in_flight"), ["member_getmember_phone"]);
  assert.equal(byName.resume_in_flight.writes[newIntent].state, "COMPLETED");
  assert.equal(byName.resume_sixth_attempt.writes[newIntent].state, "NEEDS_REVIEW");
  assert.equal(errorOf("resume_lease_active").status, "ABORTED");
  assert.equal(errorOf("resume_completed_profile_missing").status, "DATA_LOSS");
  assert.equal(resultOf("mock_register_new").member.uid, MOCK_UID);
  assert.equal(resultOf("mock_register_existing_profile").member.phone, "0900000000");

  const compensationDoc = compensationPath(op(301));
  assert.deepEqual(actionsOf("comp_turns"), ["member_addstored"]);
  assert.deepEqual(bodyOf("comp_turns", 0), {
    uid: AN, tradeNo: op(301), category: 1004, storedCategory: 6, storedValue: 10, effectiveDays: 0, bizCode: op(301),
    remark: "Nạp bù lượt thẻ: Máy số 3 nuốt lượt chơi",
  });
  assert.deepEqual(written("comp_turns"), [`audit_logs/${op(301)}-1-succeeded`, compensationDoc]);
  assert.deepEqual(resultOf("comp_turns"), {
    operationId: op(301), totalValue: 25, completedAt: iso(NOW), idempotentReplay: false,
  });
  assert.equal(bodyOf("comp_deduct", 0).remark, "Điều chỉnh trừ lượt thẻ: Máy số 3 nuốt lượt chơi");
  assert.equal(errorOf("comp_network").status, "UNAVAILABLE");
  assert.equal(byName.comp_network.writes[compensationDoc].status, "UNKNOWN");
  assert.deepEqual(errorOf("comp_refused").details, { action: "member_addstored", remoteCode: 3001 });
  assert.equal(errorOf("comp_refused_code_missing").status, "INTERNAL");
  assert.equal(resultOf("comp_replay_succeeded").idempotentReplay, true);
  assert.deepEqual(byName.comp_replay_succeeded.hk, []);
  assert.equal(errorOf("comp_processing_recent").status, "ABORTED");
  assert.deepEqual(written("comp_processing_stale"), [`audit_logs/${op(301)}-2-succeeded`, compensationDoc]);
  assert.equal(errorOf("comp_viewer").status, "PERMISSION_DENIED");
  assert.equal(resultOf("mock_comp").totalValue, 10);

  assert.deepEqual(actionsOf("prepare_new"), [
    "setmeal_getsellgoods", "basic_account_list", "setmeal_passticket_details", "order_precalculate",
  ]);
  assert.equal(envelopeOf("prepare_new", 0).version, "11.7.1");
  assert.equal(envelopeOf("prepare_new", 1).version, "11.7.1");
  assert.deepEqual(written("prepare_new"), [orderPath(orderId(1))]);
  assert.deepEqual(shadowOf("prepare_new"), ["package-prepare"]);
  assert.equal(byName.prepare_new.writes[orderPath(orderId(1))].items[0].luckyDrawTicketsPerUnit, 2);
  assert.equal(byName.prepare_vn.writes[orderPath(orderId(1))].totalAmount, 120000);
  assert.equal(byName.prepare_vn.random.invoiceToken.length, 1);
  assert.deepEqual(errorOf("prepare_vn_quote_missing").details, { action: "MEMBER_PACKAGE_QUOTE_CHANGED" });
  assert.equal(errorOf("prepare_detail_like_mock").message, "Gói thành viên không còn mở bán hoặc không cấp điểm sử dụng.");
  assert.equal(errorOf("mock_prepare").message, "Gói thành viên không còn mở bán hoặc không cấp điểm sử dụng.");
  assert.equal(errorOf("prepare_lucky_counts_missing").status, "INTERNAL");
  assert.deepEqual(written("prepare_existing"), []);
  assert.deepEqual(shadowOf("prepare_existing"), []);
  assert.deepEqual(shadowOf("cash_new"), [
    "package-prepare", "package-cash", "package-sync-start", "package-remote-order", "package-pay-attempt",
    "package-sync-finish",
  ]);
  assert.deepEqual(written("cash_new"), [orderPath(orderId(1)), `${orderPath(orderId(1))}/invoice_snapshots/payment`]);
  assert.equal(byName.cash_new.writes[orderPath(orderId(1))].status, "SYNC_SUCCESS");
  assert.equal(resultOf("cash_new").remoteOrderNumber, HK_ORDER);
  assert.equal(byName.cash_create_network.writes[orderPath(orderId(1))].status, "SYNC_FAILED");
  assert.equal(errorOf("cash_existing_syncing").status, "ABORTED");
  assert.deepEqual(actionsOf("finalize_failed_wait_first_payment"), ["order_pay_query", "order_pay", "order_pay_query"]);
  assert.equal(errorOf("finalize_failed_attempted").message, WAIT);
  assert.equal(errorOf("finalize_success_without_sync").status, "INTERNAL");
  assert.ok(resultOf("mock_finalize").remoteOrderNumber.startsWith("O-MOCK-"));
  // Không tình huống nào gọi ra ngoài 鲸舰 giả; chỉ các collection của phần này bị ghi.
  const WRITABLE = /^(pos_members|pos_member_registration_requests|pos_member_compensations|audit_logs|pos_orders)\/[^/]+$|^pos_member_registration_requests\/[^/]+\/attempts\/[^/]+$|^pos_orders\/[^/]+\/invoice_snapshots\/payment$/;
  for (const entry of calls) {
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
      generator: "functions/test/posMemberWriteScenarios.emulator.js",
      generated_at: iso(NOW),
      tz: process.env.TZ,
    },
    hk: { base_url: HK.baseUrl, app_id: HK.appId, key: HK.key },
    shadow: { url: SHADOW_URL, store_tokens: STORE_TOKENS },
    bases: BASES,
    rules,
    calls,
  };
  if (process.env.POS_MEMBER_WRITE_SCENARIOS_OUT) {
    fs.writeFileSync(process.env.POS_MEMBER_WRITE_SCENARIOS_OUT, `${JSON.stringify(output, null, 1)}\n`, "utf8");
  }
});
