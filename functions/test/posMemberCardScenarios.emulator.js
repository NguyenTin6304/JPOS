/* eslint-disable @typescript-eslint/no-require-imports */
// JJL bước C, đợt 4, phần 4.3: sinh bộ tình huống cấp thẻ, gỡ thẻ, khôi phục thẻ đối tác, gia hạn giá trị lưu trữ qua
// backend để backend JJL phát lại (jjl-data-sync, api/tests/fixtures/pos_member_card_scenarios.json). 13 thao tác của
// getPosAuthSession: getMemberCardIssueInfo, checkMemberCardForIssue, confirmMemberCardIssue, previewMemberCardReturn,
// createMemberCardReturnJob, fetchMemberCardReturnJob, controlMemberCardReturnJob, detectPartnerCardRecovery,
// previewPartnerCardRecovery, confirmPartnerCardRecovery, fetchPartnerCardRecovery, getMemberRenewalBatches,
// renewMemberStoredValue.
//
// Chạy chính code JPOS đã build (lib/) trên Firestore emulator, không bao giờ trên project thật:
// - JoyWorld: địa chỉ `.invalid`, tên đăng nhập và mật khẩu giả; 鲸舰 (HK): địa chỉ `.invalid`, mã ứng dụng và khóa giả.
//   `fetch` là bản giả trả lần lượt các phản hồi soạn sẵn của tình huống, cho cả hai bên theo đúng thứ tự gọi. Không có
//   gì ra mạng.
// - Token JoyWorld JPOS giữ trong bộ nhớ của hàm. Mỗi tình huống bắt đầu với bộ nhớ trống, rồi (tùy tình huống) đăng nhập
//   sẵn bằng các phản hồi cố định không ghi lại: `warm` có token quản lý và token thu ngân của cửa hàng 101, `manager`
//   chỉ có token quản lý, `cold` không có gì.
// - Giờ đóng băng trong một lần gọi (lượt chờ 300 ms của cấp thẻ vẫn chạy thật). Số ngẫu nhiên cố định theo tên tình
//   huống: token khóa cấp thẻ, mã thao tác từng thẻ của lô gỡ thẻ (randomUUID).
//
// Mỗi tình huống: Firestore trước (một nền cộng phần sửa), giờ, đầu vào, các phản hồi. Ghi lại: kết quả hay lỗi như khung
// callable trả; tài liệu bị ghi; từng yêu cầu gửi JoyWorld và 鲸舰 (URL, header, thân, thời gian chờ), phản hồi, và
// Firestore lúc gửi (các trường đã đổi so với lần chụp trước); các số ngẫu nhiên đã dùng. Kèm các bảng luật thuần.
//
//   npm run build && TZ=UTC FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 GCLOUD_PROJECT=demo-jjl-pos-cards \
//     POS_MEMBER_CARD_SCENARIOS_OUT=<file> node --test test/posMemberCardScenarios.emulator.js
//
// POS_MEMBER_CARD_SCENARIOS_DEBUG=<file> (không bắt buộc) ghi thêm bản tóm tắt mỗi tình huống.
//
// Dữ liệu đều là dữ liệu giả: số điện thoại 09000000xx, email đuôi example.invalid, mã thẻ và chip giả.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const nodeCrypto = require("node:crypto");
const { execSync } = require("node:child_process");

const PROJECT = "demo-jjl-pos-cards";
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
// 鲸舰 giả và JoyWorld giả: địa chỉ không bao giờ phân giải được, khóa và mật khẩu giả.
const HK = { baseUrl: "http://hk.jjl.invalid:8099", appId: "jjl-hk-app-id-gia", key: "jjl-hk-key-gia" };
const JW = { baseUrl: "http://joyworld.jjl.invalid", user: "jjl-jw-user-gia", pass: "jjl-jw-pass-gia" };
process.env.HK_API_APP_ID = HK.appId;
process.env.HK_API_KEY = HK.key;
process.env.JOYWORLD_BASE_URL = JW.baseUrl;
process.env.JOYWORLD_USER = JW.user;
process.env.JOYWORLD_PASS = JW.pass;

const RealDate = Date;
const { FieldValue, Timestamp } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
// Hàm encode của khung callable (đổi undefined thành null). firebase-functions không xuất nó trong "exports", nên nạp
// theo đường dẫn file.
const { encode } = require(path.resolve(__dirname, "../node_modules/firebase-functions/lib/common/providers/https.js"));
const { db } = require("../lib/config/firebase");
const { getPosAuthSession } = require("../lib/auth/functions");
const catalog = require("../lib/services/joyworldCatalogService");
const cardIssue = require("../lib/services/joyworldMemberCardService");
const memberPolicy = require("../lib/member/memberPolicy");
const renewalPolicy = require("../lib/member/renewalPolicy");
const renewalService = require("../lib/services/memberRenewalService");
const recoveryPolicy = require("../lib/services/partnerCardRecoveryPolicy");

const EMULATOR_DOCUMENTS =
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`;
const MINUTE_MS = 60 * 1000;

// 10:00 ngày 14/12/2026 giờ Việt Nam.
const NOW = RealDate.UTC(2026, 11, 14, 3, 0, 0, 0);
const iso = (ms) => new RealDate(ms).toISOString();
const sha256 = (value) => nodeCrypto.createHash("sha256").update(value).digest("hex");
const clone = (value) => JSON.parse(JSON.stringify(value));

function without(value, ...keys) {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

// ---------- Ghi lại một lần gọi ----------

const record = {
  active: false, warming: false, seed: "", steps: [], calls: [], random: {}, problems: [], last: {},
};
const real = { fetch: globalThis.fetch, randomUUID: nodeCrypto.randomUUID };

function take(tag, make) {
  const list = (record.random[tag] ??= []);
  const value = make(sha256(`${tag}:${record.seed}:${list.length + 1}`));
  list.push(value);
  return value;
}

const callerFrame = () => (new Error().stack ?? "").split("\n")[3] ?? "";

function uuidOf(hex) {
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// Code JPOS gọi `(0, node_crypto_1.randomUUID)()`: tra thuộc tính lúc gọi, nên thay được trên module.
nodeCrypto.randomUUID = function randomUUID(...args) {
  if (record.active) {
    const stack = callerFrame();
    if (/memberCardLinkLocks\.js:/.test(stack)) return take("lockToken", uuidOf);
    if (/memberCardReturnService\.js:/.test(stack)) return take("returnOperation", uuidOf);
    if (/[\\/]lib[\\/]/.test(stack)) record.problems.push(`randomUUID lạ: ${stack.trim()}`);
  }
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

// Đăng nhập sẵn (không ghi lại): token quản lý, một quầy, token thu ngân của cửa hàng 101 hạn 120 phút.
const WARM = { manager: "jw-manager-token-warm", cashier: "jw-cashier-token-warm", workPlaceId: "wp-warm", expiresIn: 120 };
const P = {
  managerLogin: "/basic/manager/login/account",
  workplaces: "/device/manager/workplace/getsimpleworkplace",
  cashierLogin: "/basic/cashier/login/account",
  list: "/member/cashier/member/getmember/list",
  details: "/member/cashier/member/getdetails",
  info: "/member/cashier/membercard/take/info",
  check: "/member/cashier/membercard/take/check",
  deposit: "/member/cashier/membercard/take/deposit",
  items: "/member/cashier/otherorder/getitems",
  create: "/order/cashier/order/create",
  buycard: "/member/cashier/otherorder/buycard/create",
  methods: "/system/cashier/paymentmethod/getmethods",
  pay: "/order/cashier/payment/acct/pay",
  refresh: "/order/cashier/order/refresh",
  complete: "/order/cashier/order/complete",
  cancel: "/order/cashier/order/cancel",
  confirm: "/member/cashier/membercard/take/confirm",
  timecoin: "/member/cashier/memberstore/timecoinbatch",
  enabled: "/member/cashier/memberstore/getenabledstores",
  delays: "/member/cashier/memberstore/getdelaystores",
  delay: "/member/cashier/memberstore/delay",
};

function warmReply(pathname, init) {
  if (pathname === P.managerLogin) return { success: true, data: { token: WARM.manager } };
  if (pathname === P.workplaces) return { success: true, data: [{ workPlaceId: WARM.workPlaceId }] };
  if (pathname === P.cashierLogin) {
    return { success: true, data: { token: WARM.cashier, shopId: Number(init.headers["JJ-SHOPID"]), expiresIn: WARM.expiresIn } };
  }
  return null;
}

/** Bản giả của `fetch` cho cả JoyWorld và 鲸舰: phản hồi lấy lần lượt trong danh sách của tình huống. Mỗi phản hồi ghi
 * bên nhận (`to`) và đường dẫn (JoyWorld) hay tên lệnh (鲸舰) phải tới, để bộ sinh soạn sai thì biết ngay. */
globalThis.fetch = async function fetch(input, init = {}) {
  const url = String(input);
  if (record.warming) {
    const body = url.startsWith(`${JW.baseUrl}/`) ? warmReply(new URL(url).pathname, init) : null;
    if (!body) throw new Error(`bo-sinh: dang nhap san la ${url}`);
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (!record.active) return real.fetch(input, init);
  const toJoyworld = url.startsWith(`${JW.baseUrl}/`);
  if (!toJoyworld && !url.startsWith(`${HK.baseUrl}/`)) {
    record.problems.push(`fetch lạ: ${init.method ?? "GET"} ${url}`);
    throw new Error("bo-sinh: fetch la");
  }
  const timeout = init.signal ? signalTimeouts.get(init.signal) : undefined;
  const reply = record.steps.shift();
  const target = toJoyworld ? new URL(url).pathname : JSON.parse(init.body).action;
  if (!reply) {
    record.problems.push(`gọi quá số phản hồi đã soạn: ${init.method ?? "GET"} ${url}`);
    throw new Error("bo-sinh: het phan hoi");
  }
  if (reply.to !== (toJoyworld ? "jw" : "hk") || reply.target !== target) {
    record.problems.push(`phản hồi soạn cho ${reply.to} ${reply.target} mà JPOS gọi ${toJoyworld ? "jw" : "hk"} ${target}`);
  }
  const step = {
    to: toJoyworld ? "jw" : "hk", method: init.method ?? "GET", url, headers: { ...init.headers },
    body: init.body === undefined ? null : init.body, timeout: timeout ? timeout.ms : null, reply,
  };
  record.calls.push(step);
  // Firestore lúc JPOS gửi: các trường đã đổi so với lần chụp trước. Rồi một bên khác ghi (nếu tình huống cho).
  const now = await dump();
  step.seen = fieldChanges(record.last, now);
  record.last = now;
  if (reply.during) {
    await applyDuring(reply.during);
    record.last = await dump();
  }
  if (reply.kind === "network") throw new TypeError("fetch failed");
  if (reply.kind === "timeout") {
    if (!timeout) {
      record.problems.push(`hết giờ ở yêu cầu không đặt thời gian chờ: ${url}`);
      throw new TypeError("fetch failed");
    }
    timeout.controller.abort(timeoutError());
    throw init.signal.reason;
  }
  if (reply.kind === "body-reset" && reply.body !== undefined) {
    // Nhận đủ `body` rồi mới đứt: `response.json()` vẫn hỏng như đứt từ đầu.
    let sent = false;
    const stream = new ReadableStream({
      pull(controller) {
        if (sent) {
          controller.error(new TypeError("terminated"));
          return;
        }
        sent = true;
        controller.enqueue(new TextEncoder().encode(reply.body));
      },
    });
    return new Response(stream, { status: reply.status, headers: reply.headers });
  }
  if (reply.kind === "body-reset") {
    const stream = new ReadableStream({ start(controller) { controller.error(new TypeError("terminated")); } });
    return new Response(stream, { status: reply.status, headers: reply.headers });
  }
  return new Response(reply.body, { status: reply.status, statusText: reply.statusText, headers: reply.headers });
};

// ---------- Giá trị Firestore trong bộ tình huống (như bộ sinh phần 4.2) ----------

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

/** Một bên khác ghi Firestore lúc JPOS chờ: null là xóa tài liệu, trường {"$undefined": true} là xóa trường; tài liệu
 * chưa có thì tạo. */
async function applyDuring(during) {
  for (const [documentPath, fields] of Object.entries(during)) {
    if (fields === null) {
      await db.doc(documentPath).delete();
      continue;
    }
    await db.doc(documentPath).set(Object.fromEntries(Object.entries(fields).map(([key, value]) => [
      key, value && typeof value === "object" && value.$undefined === true ? FieldValue.delete() : toFirestore(value),
    ])), { merge: true });
  }
}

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

// ---------- Phản hồi giả ----------

const reply = (status, body, statusText = "", headers = { "content-type": "application/json" }) =>
  ({ kind: "response", status, statusText, headers, body });
const NETWORK = { kind: "network" };
const TIMEOUT = { kind: "timeout" };
const BODY_RESET = { kind: "body-reset", status: 200, headers: {} };
/** Gửi đủ `body` (một JSON đúng) rồi mới đứt kết nối. */
const bodyResetAfter = (body) => ({ kind: "body-reset", status: 200, headers: { "content-type": "application/json" }, body });
/** JoyWorld trả thành công; `extra` thêm hay thay trường ngoài `data`. */
const jwOk = (data, extra = {}) => reply(200, JSON.stringify({ success: true, code: 200, msg: "", data, ...extra }), "OK");
/** JoyWorld từ chối: HTTP 200, `success: false`. */
const jwRefused = (msg, extra = {}) =>
  reply(200, JSON.stringify({ success: false, code: 500, msg, data: null, ...extra }), "OK");
const jwRaw = (body) => reply(200, JSON.stringify(body), "OK");
const jwHttp = (status, statusText = "") => reply(status, JSON.stringify({ success: false, msg: "HTTP" }), statusText);
const NOT_JSON = reply(200, "<html>Bad gateway</html>", "OK", { "content-type": "text/html" });
const hkOk = (data) => reply(200, JSON.stringify({ success: true, msg: "", code: 0, data, desc: "" }), "OK");
const hkRefused = (code, msg) => reply(200, JSON.stringify({ success: false, msg, code, data: null, desc: "" }), "OK");

/** Một bước gửi JoyWorld (`path`) hay 鲸舰 (`action`), kèm phản hồi; `during`: bên khác ghi Firestore lúc JPOS chờ. */
const jw = (target, response, during) => ({ ...response, to: "jw", target, ...(during ? { during } : {}) });
const hk = (target, response, during) => ({ ...response, to: "hk", target, ...(during ? { during } : {}) });

// ---------- Dữ liệu mẫu ----------

const SHOP = 101;
const OTHER_SHOP = 102;
const DEVICE = "device-1";
const DEVICE_OTHER = "device-2";
const credentialOf = (deviceId) => `credential-of-${deviceId}`;
const deviceAuth = (deviceId = DEVICE) => ({ device_id: deviceId, device_credential: credentialOf(deviceId) });

const AN = "uid-an";
const AN_PHONE = "0900000011";
const AN_MID = "MID-AN";
const BINH = "uid-binh";
const BINH_PHONE = "0900000012";
const CHI = "uid-chi";
const CHI_PHONE = "0900000013";
const DUNG = "uid-dung";
const DUNG_PHONE = "0900000014";
const EM = "uid-em";
const EM_PHONE = "0900000015";
const GIANG = "uid-giang";
const GIANG_PHONE = "0900000016";
const memberPath = (uid) => `pos_members/${uid}`;
const lockPath = (shopId, code) => `pos_member_card_locks/${sha256(`${shopId}:${code}`)}`;
const memberLockPath = (uid) => `pos_member_card_locks/member-${uid}`;
const jobPath = (id) => `pos_member_card_return_jobs/${id}`;
const recoveryPath = (shopId, code) => `pos_partner_card_recoveries/${sha256(`${shopId}:${code}`)}`;
const renewalPath = (uid, operationId) => `${memberPath(uid)}/stored_value_renewals/${operationId}`;
const renewalLockPath = (uid, delayId) => `${memberPath(uid)}/stored_value_renewal_locks/${delayId}`;
const op = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

const NEW_CODE = "CARD-NEW-1";
const NEW_CHIP = "04A1B2C3D4E5F6";
const SERIAL = "DSN-0001";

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

function importedMember(uid, profile = {}, overrides = {}) {
  const editable = { ...AN_PROFILE, email: null, ...profile };
  return {
    schemaVersion: 1, remoteUid: uid, mid: null, memberCode: "CARD-CHI-1", ...editable, shopId: SHOP,
    warehouseId: "hk-shop-101", hkImportUnassigned: true, createdBy: "hk-member-import", updatedBy: "hk-member-import",
    createdAt: "2026-11-20T01:00:00.000Z", updatedAt: "2026-11-20T01:00:00.000Z",
    lastRemoteSyncAt: "2026-11-20T01:00:00.000Z",
    hkSnapshot: { memberAcctId: uid, memberId: "MID-CHI", shopId: SHOP, realName: editable.fullName, phone: editable.phone },
    hkImportHash: sha256(uid), hkImportedAt: "2026-11-20T01:00:00.000Z", hkImportCompleteness: "member_list",
    hkImportMissingFields: ["email"], ...overrides,
  };
}

/** Bản ghi thẻ đối tác (danh sách 600 thẻ JPOS đã nhập). */
function recovery(code, chip, overrides = {}) {
  return {
    schemaVersion: 1, shopId: SHOP, memberCode: code, cardUuid: chip, uid: GIANG, mid: "MID-GIANG", phone: GIANG_PHONE,
    fullName: "Trương Giang", creationWarehouseId: WAREHOUSE,
    history: [{ label: "Nhập danh sách thẻ đối tác", at: "2026-11-15T02:00:00.000Z" }], state: "AVAILABLE",
    ...overrides,
  };
}

const PCODE = "PCARD-0001";
const PCHIP = "A1B2C3D4E5F60708";
const PCODE_QUEUED = "PCARD-0002";
const PCODE_DONE = "PCARD-0003";
const PCODE_REVIEW = "PCARD-0004";
const PCODE_OLD = "PCARD-0005";

function baseState() {
  return {
    "users/user-1": user(),
    "users/user-2": user({ username: "viewer", email: "viewer@example.invalid", full_name: "Chỉ Đăng Nhập", employee_id: "E002" }),
    "users/user-3": user({
      username: "other", email: "other@example.invalid", full_name: "Cửa Hàng Khác", employee_id: "E003",
      workplace_facility_id: OTHER_WAREHOUSE,
    }),
    "users/user-4": user({ username: "admin", email: "admin@example.invalid", full_name: "Quản Trị", employee_id: "E004" }),
    "users/user-5": user({ username: "return", email: "return@example.invalid", full_name: "Chỉ Gỡ Thẻ", employee_id: "E005" }),
    "users/user-8": user({ username: "text", email: "text@example.invalid", full_name: "Quyền Dạng Chuỗi", employee_id: "E008" }),
    "users/user-9": user({ username: "locked", email: "locked@example.invalid", full_name: "Bị Khóa", employee_id: "E009", status: "SUSPENDED" }),
    "users/user-11": user({ username: "global", email: "global@example.invalid", full_name: "Toàn Hệ Thống", employee_id: "E011" }),
    "roles/editor": {
      is_deleted: false,
      permissions: {
        "pos.login": true, "pos.members.return_card": true, "pos.members.restore_card": true,
        "pos.members.compensate": true,
      },
    },
    "roles/viewer": { is_deleted: false, permissions: { "pos.login": true } },
    "roles/admin": { is_deleted: false, permissions: { "*": true } },
    "roles/return_only": { is_deleted: false, permissions: { "pos.login": true, "pos.members.return_card": true } },
    "roles/text": {
      is_deleted: false,
      permissions: { "pos.login": true, "pos.members.return_card": "true", "pos.members.restore_card": "true", "pos.members.compensate": "true" },
    },
    "roles/global_cards": {
      is_deleted: false,
      permissions: { "pos.members.return_card": true, "pos.members.restore_card": true, "pos.members.compensate": true },
    },
    "user_warehouse_roles/assign-1": assignment(),
    "user_warehouse_roles/assign-2": assignment({ user_id: "user-2", role_id: "viewer" }),
    "user_warehouse_roles/assign-3": assignment({ user_id: "user-3", warehouse_id: OTHER_WAREHOUSE }),
    "user_warehouse_roles/assign-4": assignment({ user_id: "user-4", role_id: "admin", warehouse_id: null }),
    "user_warehouse_roles/assign-5": assignment({ user_id: "user-5", role_id: "return_only" }),
    "user_warehouse_roles/assign-8": assignment({ user_id: "user-8", role_id: "text" }),
    "user_warehouse_roles/assign-9": assignment({ user_id: "user-9" }),
    "user_warehouse_roles/assign-11a": assignment({ user_id: "user-11", role_id: "viewer" }),
    "user_warehouse_roles/assign-11b": assignment({ user_id: "user-11", role_id: "global_cards", warehouse_id: null }),
    [`warehouses/${WAREHOUSE}`]: {
      name: "Landmark Store", code: "LM81", type: "STORE", status: "ACTIVE", is_deleted: false, address: "Q1",
    },
    [`warehouses/${OTHER_WAREHOUSE}`]: { name: "Beta Store", code: "BT01", type: "STORE", status: "ACTIVE", is_deleted: false },
    [`pos_devices/${DEVICE}`]: device(DEVICE),
    [`pos_devices/${DEVICE_OTHER}`]: device(DEVICE_OTHER, { warehouse_id: OTHER_WAREHOUSE }),
    [memberPath(AN)]: member(AN, {}, { mid: AN_MID, memberCode: "CARD-AN-1" }),
    [memberPath(CHI)]: importedMember(CHI, { fullName: "Lê Thị Chi", phone: CHI_PHONE, gender: "FEMALE" }),
    [memberPath(DUNG)]: member(DUNG, { fullName: "Phạm Dũng", phone: DUNG_PHONE, nickName: "Dũng" }, { shopId: OTHER_SHOP }),
    [memberPath(EM)]: member(EM, { fullName: "Võ Em", phone: EM_PHONE, nickName: "Em" }, { warehouseId: OTHER_WAREHOUSE }),
    [recoveryPath(SHOP, PCODE)]: recovery(PCODE, PCHIP),
    [recoveryPath(SHOP, PCODE_QUEUED)]: recovery(PCODE_QUEUED, "B1B2C3D4", {
      state: "QUEUED", requestedBy: "user-1", warehouseId: WAREHOUSE, deviceId: DEVICE, error: null,
      updatedAt: "2026-12-13T03:00:00.000Z",
    }),
    [recoveryPath(SHOP, PCODE_DONE)]: recovery(PCODE_DONE, "C1C2C3C4", {
      state: "COMPLETED", completedAt: "2026-12-12T03:00:00.000Z", error: null,
    }),
    [recoveryPath(SHOP, PCODE_REVIEW)]: recovery(PCODE_REVIEW, "D1D2D3D4", {
      state: "NEEDS_REVIEW", error: "Tài khoản có thẻ khác.",
    }),
    [recoveryPath(SHOP, PCODE_OLD)]: recovery(PCODE_OLD, "E1E2E3E4", { schemaVersion: 2 }),
  };
}

const BASES = { main: baseState() };

// ---------- Phản hồi JoyWorld theo phần ----------

/** Tài khoản trong danh sách tìm của JoyWorld. */
const entry = (overrides = {}) => ({
  memberAcctId: AN, memberId: AN_MID, phone: AN_PHONE, memberCode: "CARD-AN-1", realName: "Nguyễn Văn An", shopId: SHOP,
  memberLevelType: 1, ...overrides,
});
const memberList = (entries = [entry()]) => jwOk(entries);
/** Chi tiết tài khoản: đang bật, cấp thường, một thẻ đang gắn. */
function details(overrides = {}) {
  return jwOk({
    memberAcctId: AN, memberId: AN_MID, shopId: SHOP, isEnabled: true, memberLevelId: "level-1", memberLevelType: 1,
    realName: "Nguyễn Văn An", phone: AN_PHONE, memberCode: "CARD-AN-1", coinBal2: 35,
    memberCardOutputs: [{ memberCode: "CARD-AN-1", icCard: "0411223344", memberCardId: "link-an-1" }],
    memberStoreInfo: [{ storeCategory: 101 }, { storeCategory: 104 }, { storeCategory: 109 }, { storeCategory: 3 }],
    ...overrides,
  });
}
const takeInfo = (maxReceiveCard = 3, takeCardNum = 1, surplusQty = 1) => jwOk({ maxReceiveCard, takeCardNum, surplusQty });
const takeCheck = (serial = SERIAL) => jwOk(serial);
const deposit = (overrides = {}) => jwOk([{ storeCategory: 1, amount: 50000, ...overrides }]);
const items = (overrides = {}) => jwOk([{ goodsId: "card-item-1", goodsName: "Thẻ thành viên", price: 50000, taxRate: 8, ...overrides }]);
const JW_ORDER = "JW-ORD-0001";
const orderCreated = (number = JW_ORDER) => jwOk(number);
const METHODS = [
  { methodId: "pm-card", methodCode: "BankCardPaymentExecutor", methodName: "Thẻ" },
  { methodId: "pm-cash", methodCode: "CashPaymentExecutor", methodName: "Tiền mặt" },
];
const methods = (rows = METHODS) => jwOk(rows);
const refreshed = (status = 3) => jwOk({ orderNumber: JW_ORDER, status });
const done = (msg = "") => jwOk(null, { msg });

/** Mua thẻ 0 đ (hết suất): 8 lệnh đúng thứ tự. */
const purchase = () => [
  jw(P.deposit, deposit()), jw(P.items, items()), jw(P.create, orderCreated()), jw(P.buycard, done()),
  jw(P.methods, methods()), jw(P.pay, done()), jw(P.refresh, refreshed()), jw(P.complete, done()),
];

/** Thẻ mới đã gắn vào chi tiết. */
const attachedDetails = (overrides = {}) => details({
  memberCardOutputs: [
    { memberCode: "CARD-AN-1", icCard: "0411223344", memberCardId: "link-an-1" },
    { memberCode: NEW_CODE, icCard: NEW_CHIP, memberCardId: "link-an-2" },
  ],
  ...overrides,
});

// ---------- Đầu vào ----------

const scope = (overrides = {}) => ({ shopId: SHOP, warehouseId: WAREHOUSE, ...overrides });
const issueInfo = (overrides = {}) => scope({ uid: AN, lookupQuery: AN_PHONE, ...overrides });
const issueCheck = (overrides = {}) => scope({ memberCode: NEW_CODE, ...overrides });
const issueConfirm = (overrides = {}) => scope({
  uid: AN, lookupQuery: AN_PHONE, memberAcctId: AN, memberCode: NEW_CODE, memberIcCard: NEW_CHIP,
  dynamicSerialNo: SERIAL, ...overrides,
});

/** Lời gọi: `jwCache` là token JoyWorld đăng nhập sẵn; `shopId` là HK_API_SHOP_ID của hàm (null là không đặt); `hkMock`
 * là chế độ giả có sẵn của 鲸舰 trong JPOS (HK_API_BASE_URL rỗng). */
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
    jwCache: options.jwCache ?? "warm",
    hkMock: options.hkMock ?? false,
    noKey: options.noKey ?? false,
    steps: options.steps ?? [],
  };
}

const SAMPLES = {
  getMemberCardIssueInfo: issueInfo(),
  checkMemberCardForIssue: issueCheck(),
  confirmMemberCardIssue: issueConfirm(),
  previewMemberCardReturn: scope({ memberCode: "CARD-AN-1", cardUuid: "0411223344" }),
  createMemberCardReturnJob: scope({ jobId: "11111111-2222-4333-8444-555555555555", cards: [] }),
  fetchMemberCardReturnJob: scope({ jobId: "11111111-2222-4333-8444-555555555555" }),
  controlMemberCardReturnJob: scope({ jobId: "11111111-2222-4333-8444-555555555555", action: "PAUSE" }),
  detectPartnerCardRecovery: scope({ memberCode: "PCARD-9999", cardUuid: "ABCDEF01" }),
  previewPartnerCardRecovery: scope({ memberCode: PCODE, cardUuid: PCHIP }),
  confirmPartnerCardRecovery: scope({ memberCode: PCODE, cardUuid: PCHIP }),
  fetchPartnerCardRecovery: scope({ memberCode: PCODE, cardUuid: PCHIP }),
  getMemberRenewalBatches: scope({ uid: AN, category: 101 }),
  renewMemberStoredValue: scope({
    uid: AN, category: 101, operationId: op(1), delayId: "batch-1", delayDate: "2027-01-31", remark: "Gia hạn cho khách",
  }),
};

// Khung chung: chưa đăng nhập, điểm bán khác máy, thiếu đầu vào, người dùng không vào được điểm bán. Không lượt nào tới
// JoyWorld.
function frameCalls(add) {
  for (const [action, payload] of Object.entries(SAMPLES)) {
    add(`frame_${action}_not_signed_in`, action, payload, { uid: null });
    add(`frame_${action}_other_store`, action, { ...payload, warehouseId: OTHER_WAREHOUSE });
    add(`frame_${action}_no_payload`, action, undefined);
    add(`frame_${action}_payload_array`, action, [payload]);
    add(`frame_${action}_user_other_store`, action, payload, { uid: "user-3" });
    add(`frame_${action}_user_missing`, action, payload, { uid: "user-none" });
    add(`frame_${action}_shop_missing`, action, payload, { shopId: null, uid: "user-3" });
  }
  add("frame_device_other_store", "getMemberCardIssueInfo", issueInfo(), { device: DEVICE_OTHER });
  add("frame_warehouse_number", "checkMemberCardForIssue", issueCheck({ warehouseId: 7 }));
}

// ---------- Cấp thẻ ----------

const INFO_STEPS = () => [jw(P.list, memberList()), jw(P.details, details()), jw(P.info, takeInfo())];

function issueInfoCalls(add) {
  const A = "getMemberCardIssueInfo";
  add("info_ok", A, issueInfo(), { steps: INFO_STEPS() });
  add("info_admin", A, issueInfo(), { uid: "user-4", steps: INFO_STEPS() });
  add("info_viewer", A, issueInfo(), { uid: "user-2", steps: INFO_STEPS() });
  add("info_other_shop_id", A, issueInfo({ shopId: OTHER_SHOP }), {
    jwCache: "manager",
    steps: [
      jw(P.workplaces, jwOk([{ workPlaceId: "wp-102" }])),
      jw(P.cashierLogin, jwOk({ token: "jw-cashier-102", shopId: OTHER_SHOP, expiresIn: 60 })),
      ...INFO_STEPS(),
    ],
  });
  add("info_shop_string", A, issueInfo({ shopId: "101" }));
  add("info_shop_zero", A, issueInfo({ shopId: 0 }));
  add("info_shop_fraction", A, issueInfo({ shopId: 101.5 }));
  add("info_uid_missing", A, without(issueInfo(), "uid"));
  add("info_uid_blank", A, issueInfo({ uid: "   " }));
  add("info_uid_long", A, issueInfo({ uid: "u".repeat(129) }));
  add("info_lookup_missing", A, without(issueInfo(), "lookupQuery"));
  add("info_lookup_long", A, issueInfo({ lookupQuery: "1".repeat(129) }));
  add("info_lookup_padded", A, issueInfo({ lookupQuery: `  ${AN_PHONE}  ` }), { steps: INFO_STEPS() });
  add("info_warehouse_blank", A, issueInfo({ warehouseId: " " }));
  // Tìm tài khoản: khớp đúng số điện thoại hay mã thẻ (không phân biệt hoa thường), hay danh sách chỉ một dòng.
  add("info_lookup_by_card_code", A, issueInfo({ lookupQuery: "card-an-1" }), { steps: INFO_STEPS() });
  add("info_lookup_single_other", A, issueInfo({ lookupQuery: "0999" }), { steps: INFO_STEPS() });
  add("info_lookup_two_one_exact", A, issueInfo(), {
    steps: [
      jw(P.list, memberList([entry({ memberAcctId: "uid-khac", phone: "0900000099", memberCode: "X" }), entry()])),
      jw(P.details, details()), jw(P.info, takeInfo()),
    ],
  });
  add("info_lookup_two_none_exact", A, issueInfo({ lookupQuery: "0900" }), {
    steps: [jw(P.list, memberList([entry(), entry({ memberAcctId: "uid-khac", phone: "0900000099" })]))],
  });
  add("info_lookup_empty", A, issueInfo(), { steps: [jw(P.list, memberList([]))] });
  add("info_lookup_not_array", A, issueInfo(), { steps: [jw(P.list, jwOk({ items: [entry()] }))] });
  add("info_lookup_null_data", A, issueInfo(), { steps: [jw(P.list, jwOk(null))] });
  add("info_lookup_acct_number", A, issueInfo(), {
    steps: [jw(P.list, memberList([entry({ memberAcctId: 12345 })])), jw(P.details, details()), jw(P.info, takeInfo())],
  });
  add("info_lookup_acct_blank", A, issueInfo(), { steps: [jw(P.list, memberList([entry({ memberAcctId: "  " })]))] });
  add("info_lookup_phone_number", A, issueInfo({ lookupQuery: "900000011" }), {
    steps: [
      jw(P.list, memberList([entry({ phone: 900000011 }), entry({ memberAcctId: "x", phone: "1" })])),
      jw(P.details, details()), jw(P.info, takeInfo()),
    ],
  });
  add("info_lookup_entry_not_object", A, issueInfo(), { steps: [jw(P.list, memberList(["uid-an"]))] });
  add("info_lookup_upper_i", A, issueInfo({ lookupQuery: "CARD-İ" }), {
    steps: [jw(P.list, memberList([entry({ memberCode: "card-i̇" }), entry({ memberAcctId: "x" })])), jw(P.details, details()), jw(P.info, takeInfo())],
  });
  add("info_lookup_refused", A, issueInfo(), { steps: [jw(P.list, jwRefused("Không tìm thấy thông tin thành viên"))] });
  add("info_lookup_refused_blank", A, issueInfo(), { steps: [jw(P.list, jwRefused("   "))] });
  add("info_lookup_refused_msg_number", A, issueInfo(), { steps: [jw(P.list, jwRefused(42))] });
  add("info_lookup_success_text", A, issueInfo(), { steps: [jw(P.list, jwRaw({ success: "true", data: [entry()] }))] });
  add("info_lookup_http_500", A, issueInfo(), { steps: [jw(P.list, jwHttp(500, "Internal Server Error"))] });
  add("info_lookup_http_404", A, issueInfo(), { steps: [jw(P.list, jwHttp(404))] });
  add("info_lookup_network", A, issueInfo(), { steps: [jw(P.list, NETWORK)] });
  add("info_lookup_timeout", A, issueInfo(), { steps: [jw(P.list, TIMEOUT)] });
  add("info_lookup_not_json", A, issueInfo(), { steps: [jw(P.list, NOT_JSON)] });
  add("info_lookup_body_reset", A, issueInfo(), { steps: [jw(P.list, BODY_RESET)] });
  add("info_lookup_body_reset_after_json", A, issueInfo(), { steps: [jw(P.list, bodyResetAfter(memberList().body))] });
  add("info_lookup_body_null", A, issueInfo(), { steps: [jw(P.list, reply(200, "null", "OK"))] });
  // Token hết hiệu lực: 401 thì đăng nhập lại một lần (token quản lý vẫn còn), rồi gửi lại.
  add("info_lookup_401_relogin", A, issueInfo(), {
    steps: [
      jw(P.list, jwHttp(401)),
      jw(P.workplaces, jwOk([{ workPlaceId: "wp-1" }])),
      jw(P.cashierLogin, jwOk({ token: "jw-cashier-new", shopId: SHOP, expiresIn: 30 })),
      ...INFO_STEPS(),
    ],
  });
  add("info_lookup_401_twice", A, issueInfo(), {
    steps: [
      jw(P.list, jwHttp(401)),
      jw(P.workplaces, jwOk([{ workPlaceId: "wp-1" }])),
      jw(P.cashierLogin, jwOk({ token: "jw-cashier-new", shopId: SHOP, expiresIn: 30 })),
      jw(P.list, jwHttp(401)),
    ],
  });
  add("info_lookup_401_relogin_fails", A, issueInfo(), {
    steps: [jw(P.list, jwHttp(401)), jw(P.workplaces, jwOk([]))],
  });
  // Chi tiết: tài khoản phải đang bật (đúng true).
  add("info_disabled", A, issueInfo(), {
    steps: [jw(P.list, memberList()), jw(P.details, details({ isEnabled: false }))],
  });
  add("info_enabled_text", A, issueInfo(), {
    steps: [jw(P.list, memberList()), jw(P.details, details({ isEnabled: "true" }))],
  });
  add("info_details_null", A, issueInfo(), { steps: [jw(P.list, memberList()), jw(P.details, jwOk(null))] });
  add("info_details_array", A, issueInfo(), { steps: [jw(P.list, memberList()), jw(P.details, jwOk([{ isEnabled: true }]))] });
  add("info_details_refused", A, issueInfo(), { steps: [jw(P.list, memberList()), jw(P.details, jwRefused("Tài khoản không tồn tại"))] });
  add("info_details_network", A, issueInfo(), { steps: [jw(P.list, memberList()), jw(P.details, NETWORK)] });
  // Giới hạn thẻ: số không âm, chuỗi số, null (thành 0), số lẻ (cắt phần lẻ), âm hay chữ thì sai dạng.
  const limits = {
    text_numbers: takeInfo("3", "1", "2"),
    null_values: jwOk({ maxReceiveCard: null, takeCardNum: null, surplusQty: null }),
    fractions: takeInfo(2.9, 0.5, 1.99),
    booleans: jwOk({ maxReceiveCard: true, takeCardNum: false, surplusQty: true }),
    empty_text: takeInfo("", " ", "0"),
    negative: takeInfo(3, -1, 1),
    word: takeInfo(3, 1, "một"),
    missing: jwOk({ maxReceiveCard: 3, takeCardNum: 1 }),
    data_null: jwOk(null),
    infinity_text: takeInfo("Infinity", 0, 0),
    array_value: jwOk({ maxReceiveCard: [5], takeCardNum: [], surplusQty: ["2"] }),
    hex_text: takeInfo("0x10", "1e1", " 2 "),
    negative_zero: jwOk({ maxReceiveCard: -0, takeCardNum: "-0", surplusQty: "-0.5" }),
  };
  for (const [name, response] of Object.entries(limits)) {
    add(`info_limit_${name}`, A, issueInfo(), { steps: [jw(P.list, memberList()), jw(P.details, details()), jw(P.info, response)] });
  }
  add("info_limit_refused", A, issueInfo(), {
    steps: [jw(P.list, memberList()), jw(P.details, details()), jw(P.info, jwRefused("Chưa cấu hình thẻ"))],
  });
  // Đăng nhập khi chưa có token nào.
  const login = (cashier = jwOk({ token: "jw-cashier-cold", shopId: SHOP, expiresIn: 120 })) => [
    jw(P.managerLogin, jwOk({ token: "jw-manager-cold" })),
    jw(P.workplaces, jwOk([{ workPlaceId: "wp-1" }])),
    jw(P.cashierLogin, cashier),
  ];
  add("login_cold", A, issueInfo(), { jwCache: "cold", steps: [...login(), ...INFO_STEPS()] });
  add("login_manager_token_top_level", A, issueInfo(), {
    jwCache: "cold",
    steps: [
      jw(P.managerLogin, jwRaw({ success: true, token: "jw-manager-top", data: { token: "jw-manager-nested" } })),
      jw(P.workplaces, jwOk([{ workPlaceId: "wp-1" }])),
      jw(P.cashierLogin, jwOk({ token: "jw-cashier-cold", shopId: SHOP, expiresIn: 120 })),
      ...INFO_STEPS(),
    ],
  });
  add("login_manager_token_empty_top", A, issueInfo(), {
    jwCache: "cold",
    steps: [
      jw(P.managerLogin, jwRaw({ success: true, token: "", data: { token: "jw-manager-nested" } })),
      jw(P.workplaces, jwOk([{ workPlaceId: "wp-1" }])),
      jw(P.cashierLogin, jwOk({ token: "jw-cashier-cold", shopId: SHOP, expiresIn: 120 })),
      ...INFO_STEPS(),
    ],
  });
  add("login_manager_token_missing", A, issueInfo(), {
    jwCache: "cold", steps: [jw(P.managerLogin, jwOk({ name: "quan-ly" }))],
  });
  add("login_manager_token_number", A, issueInfo(), {
    jwCache: "cold", steps: [jw(P.managerLogin, jwOk({ token: 12345 }))],
  });
  add("login_manager_http_403", A, issueInfo(), { jwCache: "cold", steps: [jw(P.managerLogin, jwHttp(403))] });
  add("login_manager_refused_with_token", A, issueInfo(), {
    jwCache: "cold",
    steps: [
      jw(P.managerLogin, jwRaw({ success: false, msg: "Sai mật khẩu", data: { token: "jw-manager-anyway" } })),
      jw(P.workplaces, jwOk([{ workPlaceId: "wp-1" }])),
      jw(P.cashierLogin, jwOk({ token: "jw-cashier-cold", shopId: SHOP, expiresIn: 120 })),
      ...INFO_STEPS(),
    ],
  });
  add("login_manager_network", A, issueInfo(), { jwCache: "cold", steps: [jw(P.managerLogin, NETWORK)] });
  add("login_manager_not_json", A, issueInfo(), { jwCache: "cold", steps: [jw(P.managerLogin, NOT_JSON)] });
  add("login_manager_body_reset_after_json", A, issueInfo(), {
    jwCache: "cold", steps: [jw(P.managerLogin, bodyResetAfter(jwRaw({ success: true, token: "jw-manager-reset" }).body))],
  });
  add("login_manager_body_array", A, issueInfo(), { jwCache: "cold", steps: [jw(P.managerLogin, jwRaw(["jw-manager"]))] });
  add("login_workplaces_401_refresh", A, issueInfo(), {
    jwCache: "manager",
    steps: [
      jw(P.workplaces, jwHttp(401)),
      jw(P.managerLogin, jwOk({ token: "jw-manager-new" })),
      jw(P.workplaces, jwOk([{ workPlaceId: "wp-1" }])),
      jw(P.cashierLogin, jwOk({ token: "jw-cashier-new", shopId: SHOP, expiresIn: 120 })),
      ...INFO_STEPS(),
    ],
  });
  add("login_workplaces_401_twice", A, issueInfo(), {
    jwCache: "manager",
    steps: [jw(P.workplaces, jwHttp(401)), jw(P.managerLogin, jwOk({ token: "jw-manager-new" })), jw(P.workplaces, jwHttp(401))],
  });
  add("login_workplaces_http_500", A, issueInfo(), { jwCache: "manager", steps: [jw(P.workplaces, jwHttp(500))] });
  add("login_workplaces_refused", A, issueInfo(), {
    jwCache: "manager", steps: [jw(P.workplaces, jwRaw({ success: false, data: [] }))],
  });
  add("login_workplaces_not_array", A, issueInfo(), {
    jwCache: "manager", steps: [jw(P.workplaces, jwOk({ workPlaceId: "wp-1" }))],
  });
  add("login_workplaces_empty", A, issueInfo(), { jwCache: "manager", steps: [jw(P.workplaces, jwOk([]))] });
  add("login_workplaces_filtered", A, issueInfo(), {
    jwCache: "manager",
    steps: [
      jw(P.workplaces, jwOk([{ workPlaceId: "" }, { workPlaceId: 7 }, null, { id: "wp-x" }, { workPlaceId: "wp-2" }, { workPlaceId: "wp-2" }])),
      jw(P.cashierLogin, jwOk({ token: "jw-cashier-2", shopId: SHOP, expiresIn: 120 })),
      ...INFO_STEPS(),
    ],
  });
  add("login_workplaces_none_valid", A, issueInfo(), {
    jwCache: "manager", steps: [jw(P.workplaces, jwOk([{ workPlaceId: "" }, { workPlaceId: 3 }]))],
  });
  // Thử lần lượt các quầy: HTTP lỗi, từ chối, thiếu token, khác cửa hàng thì sang quầy sau.
  add("login_cashier_tries_workplaces", A, issueInfo(), {
    jwCache: "manager",
    steps: [
      jw(P.workplaces, jwOk([
        { workPlaceId: "wp-1" }, { workPlaceId: "wp-2" }, { workPlaceId: "wp-3" }, { workPlaceId: "wp-4" },
        { workPlaceId: "wp-5" },
      ])),
      jw(P.cashierLogin, jwHttp(500)),
      jw(P.cashierLogin, jwRefused("Quầy đang được dùng")),
      jw(P.cashierLogin, jwOk({ shopId: SHOP, expiresIn: 120 })),
      jw(P.cashierLogin, jwOk({ token: "jw-cashier-wrong-shop", shopId: OTHER_SHOP, expiresIn: 120 })),
      jw(P.cashierLogin, jwOk({ token: "jw-cashier-5", shopId: "101", expiresIn: "6" })),
      ...INFO_STEPS(),
    ],
  });
  add("login_cashier_all_fail", A, issueInfo(), {
    jwCache: "manager",
    steps: [
      jw(P.workplaces, jwOk([{ workPlaceId: "wp-1" }, { workPlaceId: "wp-2" }])),
      jw(P.cashierLogin, jwHttp(401)),
      jw(P.cashierLogin, jwOk({ token: "", shopId: SHOP })),
    ],
  });
  add("login_cashier_not_json", A, issueInfo(), {
    jwCache: "manager",
    steps: [jw(P.workplaces, jwOk([{ workPlaceId: "wp-1" }, { workPlaceId: "wp-2" }])), jw(P.cashierLogin, NOT_JSON)],
  });
  add("login_cashier_network", A, issueInfo(), {
    jwCache: "manager",
    steps: [jw(P.workplaces, jwOk([{ workPlaceId: "wp-1" }])), jw(P.cashierLogin, NETWORK)],
  });
  add("login_cashier_data_not_object", A, issueInfo(), {
    jwCache: "manager",
    steps: [jw(P.workplaces, jwOk([{ workPlaceId: "wp-1" }])), jw(P.cashierLogin, jwOk("jw-cashier-text"))],
  });
  add("login_cashier_shop_missing", A, issueInfo(), {
    jwCache: "manager",
    steps: [jw(P.workplaces, jwOk([{ workPlaceId: "wp-1" }])), jw(P.cashierLogin, jwOk({ token: "jw-cashier-x" }))],
  });
}

function issueCheckCalls(add) {
  const A = "checkMemberCardForIssue";
  add("check_ok", A, issueCheck(), { steps: [jw(P.check, takeCheck())] });
  add("check_serial_number", A, issueCheck(), { steps: [jw(P.check, takeCheck(778899))] });
  add("check_serial_blank", A, issueCheck(), { steps: [jw(P.check, takeCheck("   "))] });
  add("check_serial_null", A, issueCheck(), { steps: [jw(P.check, jwOk(null))] });
  add("check_serial_object", A, issueCheck(), { steps: [jw(P.check, jwOk({ serial: "x" }))] });
  add("check_serial_padded", A, issueCheck(), { steps: [jw(P.check, takeCheck("  DSN-9  "))] });
  add("check_serial_huge", A, issueCheck(), { steps: [jw(P.check, reply(200, '{"success":true,"data":1e400}', "OK"))] });
  add("check_serial_float", A, issueCheck(), { steps: [jw(P.check, takeCheck(0.1 + 0.2))] });
  add("check_serial_big_int", A, issueCheck(), { steps: [jw(P.check, reply(200, '{"success":true,"data":123456789012345678901}', "OK"))] });
  add("check_refused", A, issueCheck(), { steps: [jw(P.check, jwRefused("Thẻ đã được sử dụng"))] });
  add("check_network", A, issueCheck(), { steps: [jw(P.check, NETWORK)] });
  add("check_code_missing", A, without(issueCheck(), "memberCode"));
  add("check_code_blank", A, issueCheck({ memberCode: "" }));
  add("check_code_symbols", A, issueCheck({ memberCode: "CARD 1" }));
  add("check_code_long", A, issueCheck({ memberCode: "C".repeat(65) }));
  add("check_code_padded", A, issueCheck({ memberCode: "  CARD-9  " }), { steps: [jw(P.check, takeCheck())] });
  add("check_code_number", A, issueCheck({ memberCode: 12345 }));
  add("check_viewer", A, issueCheck(), { uid: "user-2", steps: [jw(P.check, takeCheck())] });
}

/** Các bước đọc của lượt gắn thẻ đến trước lệnh gắn: tìm, chi tiết, thẻ ở 鲸舰, giới hạn, kiểm thẻ. */
const confirmReads = (overrides = {}) => [
  jw(P.list, overrides.list ?? memberList()),
  jw(P.details, overrides.details ?? details()),
  hk("member_getmembercode", overrides.cards ?? hkOk([{ memberCode: "CARD-AN-1", cardStatus: 1 }])),
  jw(P.info, overrides.info ?? takeInfo()),
  jw(P.check, overrides.check ?? takeCheck()),
];

function issueConfirmCalls(add) {
  const A = "confirmMemberCardIssue";
  const NEW_LOCK = lockPath(SHOP, NEW_CODE);
  const AN_LOCK = memberLockPath(AN);
  add("confirm_ok", A, issueConfirm(), { steps: [...confirmReads(), jw(P.confirm, done("Cấp thẻ thành công"))] });
  add("confirm_ok_blank_message", A, issueConfirm(), { steps: [...confirmReads(), jw(P.confirm, done("  "))] });
  add("confirm_ok_message_number", A, issueConfirm(), { steps: [...confirmReads(), jw(P.confirm, jwOk(null, { msg: 7 }))] });
  add("confirm_without_serial", A, without(issueConfirm(), "dynamicSerialNo"), {
    steps: [...confirmReads({ check: jwOk(null) }), jw(P.confirm, done())],
  });
  add("confirm_serial_blank", A, issueConfirm({ dynamicSerialNo: "" }), {
    steps: [...confirmReads({ check: jwOk("") }), jw(P.confirm, done())],
  });
  add("confirm_serial_changed", A, issueConfirm(), { steps: confirmReads({ check: takeCheck("DSN-0002") }) });
  add("confirm_serial_now_missing", A, issueConfirm(), { steps: confirmReads({ check: jwOk(null) }) });
  add("confirm_serial_number_matches_text", A, issueConfirm({ dynamicSerialNo: "778899" }), {
    steps: [...confirmReads({ check: takeCheck(778899) }), jw(P.confirm, done())],
  });
  add("confirm_limit_reached", A, issueConfirm(), { steps: confirmReads({ info: takeInfo(2, 2, 0) }).slice(0, 4) });
  add("confirm_limit_over", A, issueConfirm(), { steps: confirmReads({ info: takeInfo(2, 5, 1) }).slice(0, 4) });
  add("confirm_limit_zero_means_none", A, issueConfirm(), {
    steps: [...confirmReads({ info: takeInfo(0, 9, 1) }), jw(P.confirm, done())],
  });
  add("confirm_limit_invalid", A, issueConfirm(), { steps: confirmReads({ info: takeInfo(3, "x", 1) }).slice(0, 4) });
  // Thẻ đã gắn: thấy trong chi tiết (đúng mã và chip), hay trong danh sách thẻ 鲸舰.
  add("confirm_already_in_details", A, issueConfirm(), {
    steps: [jw(P.list, memberList()), jw(P.details, attachedDetails())],
  });
  add("confirm_details_code_only", A, issueConfirm(), {
    steps: [
      ...confirmReads({ details: details({ memberCardOutputs: [{ memberCode: NEW_CODE, icCard: "FFFF" }] }) }),
      jw(P.confirm, done()),
    ],
  });
  add("confirm_details_chip_lower", A, issueConfirm({ memberIcCard: NEW_CHIP.toLowerCase() }), {
    steps: [
      jw(P.list, memberList()),
      jw(P.details, attachedDetails()),
      hk("member_getmembercode", hkOk([{ memberCode: "CARD-AN-1" }])),
      jw(P.info, takeInfo()), jw(P.check, takeCheck()), jw(P.confirm, done()),
    ],
  });
  add("confirm_details_outputs_not_array", A, issueConfirm(), {
    steps: [...confirmReads({ details: details({ memberCardOutputs: { memberCode: NEW_CODE } }) }), jw(P.confirm, done())],
  });
  add("confirm_details_card_number_code", A, issueConfirm({ memberCode: "12345", memberIcCard: "777" }), {
    steps: [
      jw(P.list, memberList()),
      jw(P.details, details({ memberCardOutputs: [{ memberCode: 12345, icCard: 777 }] })),
    ],
  });
  add("confirm_already_in_hk", A, issueConfirm(), {
    steps: [jw(P.list, memberList()), jw(P.details, details()), hk("member_getmembercode", hkOk([{ memberCode: NEW_CODE }]))],
  });
  add("confirm_hk_cards_refused", A, issueConfirm(), {
    steps: [...confirmReads({ cards: hkRefused(1001, "Không có thẻ") }), jw(P.confirm, done())],
  });
  // 鲸舰 trả success false mà vẫn có danh sách thẻ: JPOS coi như chưa gắn.
  add("confirm_hk_cards_refused_with_card", A, issueConfirm(), {
    steps: [
      ...confirmReads({ cards: reply(200, JSON.stringify({ success: false, msg: "Lỗi", code: 1001, data: [{ memberCode: NEW_CODE }], desc: "" }), "OK") }),
      jw(P.confirm, done()),
    ],
  });
  add("confirm_hk_cards_network", A, issueConfirm(), {
    steps: [...confirmReads({ cards: NETWORK }), jw(P.confirm, done())],
  });
  add("confirm_hk_cards_not_array", A, issueConfirm(), {
    steps: [...confirmReads({ cards: hkOk({ memberCode: NEW_CODE }) }), jw(P.confirm, done())],
  });
  add("confirm_hk_cards_number_code", A, issueConfirm({ memberCode: "12345" }), {
    steps: [jw(P.list, memberList()), jw(P.details, details()), hk("member_getmembercode", hkOk([{ memberCode: 12345 }]))],
  });
  add("confirm_hk_mock", A, issueConfirm({ memberCode: "MOCK-CARD-001" }), {
    hkMock: true, steps: [jw(P.list, memberList()), jw(P.details, details())],
  });
  add("confirm_hk_mock_other_card", A, issueConfirm(), {
    hkMock: true,
    steps: [jw(P.list, memberList()), jw(P.details, details()), jw(P.info, takeInfo()), jw(P.check, takeCheck()), jw(P.confirm, done())],
  });
  // Tài khoản: uid phải đúng tài khoản gắn thẻ; tìm lại phải ra đúng tài khoản; tài khoản phải đang bật.
  add("confirm_uid_differs", A, issueConfirm({ memberAcctId: "uid-khac" }));
  add("confirm_account_changed", A, issueConfirm(), {
    steps: [jw(P.list, memberList([entry({ memberAcctId: "uid-khac" })]))],
  });
  add("confirm_disabled", A, issueConfirm(), {
    steps: [jw(P.list, memberList()), jw(P.details, details({ isEnabled: false }))],
  });
  add("confirm_lookup_not_found", A, issueConfirm(), { steps: [jw(P.list, memberList([]))] });
  add("confirm_confirm_refused", A, issueConfirm(), {
    steps: [...confirmReads(), jw(P.confirm, jwRefused("Thẻ không hợp lệ"))],
  });
  add("confirm_confirm_network", A, issueConfirm(), { steps: [...confirmReads(), jw(P.confirm, NETWORK)] });
  add("confirm_confirm_timeout", A, issueConfirm(), { steps: [...confirmReads(), jw(P.confirm, TIMEOUT)] });
  add("confirm_input_chip_missing", A, without(issueConfirm(), "memberIcCard"));
  add("confirm_input_chip_long", A, issueConfirm({ memberIcCard: "A".repeat(129) }));
  add("confirm_input_acct_missing", A, without(issueConfirm(), "memberAcctId"));
  add("confirm_input_code_missing", A, without(issueConfirm(), "memberCode"));
  add("confirm_input_serial_long", A, issueConfirm({ dynamicSerialNo: "S".repeat(257) }));
  add("confirm_input_serial_number", A, issueConfirm({ dynamicSerialNo: 5 }));
  add("confirm_input_padded", A, issueConfirm({ uid: ` ${AN} `, memberAcctId: AN, memberCode: ` ${NEW_CODE} ` }), {
    steps: [...confirmReads(), jw(P.confirm, done())],
  });
  add("confirm_viewer", A, issueConfirm(), { uid: "user-2", steps: [...confirmReads(), jw(P.confirm, done())] });
  // Hồ sơ trong POS: không có thì bỏ qua; hỏng thì báo lưu local lỗi sau khi JoyWorld đã gắn.
  add("confirm_profile_missing", A, issueConfirm({ uid: BINH, memberAcctId: BINH, lookupQuery: BINH_PHONE }), {
    steps: [
      jw(P.list, memberList([entry({ memberAcctId: BINH, phone: BINH_PHONE, memberCode: null })])),
      jw(P.details, details({ memberAcctId: BINH, memberCardOutputs: [] })),
      hk("member_getmembercode", hkOk([])), jw(P.info, takeInfo(0, 0, 1)), jw(P.check, takeCheck()),
      jw(P.confirm, done()),
    ],
  });
  add("confirm_profile_broken", A, issueConfirm(), {
    set: { [memberPath(AN)]: without(member(AN), "schemaVersion") },
    steps: [...confirmReads(), jw(P.confirm, done())],
  });
  add("confirm_profile_other_id", A, issueConfirm(), {
    set: { [memberPath(AN)]: member("uid-khac") }, steps: [...confirmReads(), jw(P.confirm, done())],
  });
  add("confirm_profile_shop_text", A, issueConfirm(), {
    set: { [memberPath(AN)]: member(AN, {}, { shopId: "101" }) }, steps: [...confirmReads(), jw(P.confirm, done())],
  });
  add("confirm_profile_shop_zero", A, issueConfirm(), {
    set: { [memberPath(AN)]: member(AN, {}, { shopId: 0 }) }, steps: [...confirmReads(), jw(P.confirm, done())],
  });
  add("confirm_profile_imported", A, issueConfirm({ uid: CHI, memberAcctId: CHI, lookupQuery: CHI_PHONE }), {
    steps: [
      jw(P.list, memberList([entry({ memberAcctId: CHI, phone: CHI_PHONE })])),
      jw(P.details, details({ memberAcctId: CHI, memberCardOutputs: [] })),
      hk("member_getmembercode", hkOk([])), jw(P.info, takeInfo()), jw(P.check, takeCheck()), jw(P.confirm, done()),
    ],
  });
  add("confirm_profile_deleted_during", A, issueConfirm(), {
    steps: [...confirmReads(), jw(P.confirm, done(), { [memberPath(AN)]: null })],
  });
  // Khóa: khóa cấp thẻ còn hạn, khóa đã hết hạn, khóa gỡ thẻ (không hết hạn); bên khác giữ khóa lúc đang gắn.
  const issueLock = (expiresAt) => ({ kind: "ISSUE", token: "lock-khac", expiresAt });
  add("confirm_card_locked", A, issueConfirm(), { set: { [NEW_LOCK]: issueLock(NOW + MINUTE_MS) } });
  add("confirm_member_locked", A, issueConfirm(), { set: { [AN_LOCK]: issueLock(NOW + 1) } });
  add("confirm_lock_expired", A, issueConfirm(), {
    set: { [NEW_LOCK]: issueLock(NOW), [AN_LOCK]: issueLock(NOW - MINUTE_MS) },
    steps: [...confirmReads(), jw(P.confirm, done())],
  });
  add("confirm_lock_expiry_text", A, issueConfirm(), {
    set: { [NEW_LOCK]: issueLock(String(NOW + MINUTE_MS)) },
  });
  add("confirm_lock_expiry_missing", A, issueConfirm(), {
    set: { [NEW_LOCK]: { kind: "ISSUE", token: "lock-khac" } }, steps: [...confirmReads(), jw(P.confirm, done())],
  });
  add("confirm_return_lock", A, issueConfirm(), {
    set: { [AN_LOCK]: { kind: "RETURN", recoveryId: "rec-1", token: "rec-1" } },
  });
  add("confirm_lock_taken_during", A, issueConfirm(), {
    steps: [...confirmReads(), jw(P.confirm, done(), { [NEW_LOCK]: { token: "lock-khac" } })],
  });
  add("confirm_lock_deleted_during", A, issueConfirm(), {
    steps: [...confirmReads(), jw(P.confirm, done(), { [AN_LOCK]: null })],
  });
  add("confirm_lock_stays_on_error", A, issueConfirm(), { steps: confirmReads({ check: takeCheck("DSN-X") }) });
  add("confirm_validation_before_lock", A, issueConfirm({ memberCode: "bad code" }));
  add("confirm_other_shop_lock", A, issueConfirm({ shopId: OTHER_SHOP }), {
    jwCache: "manager",
    steps: [
      jw(P.workplaces, jwOk([{ workPlaceId: "wp-102" }])),
      jw(P.cashierLogin, jwOk({ token: "jw-cashier-102", shopId: OTHER_SHOP, expiresIn: 60 })),
      ...confirmReads({ details: details({ shopId: OTHER_SHOP }) }), jw(P.confirm, done()),
    ],
  });
}

/** Đọc của lượt gắn thẻ khi hết suất (surplus 0), cho tới trước bước mua thẻ. */
const exhaustedReads = (overrides = {}) => confirmReads({ info: takeInfo(3, 1, 0), ...overrides });

function purchaseCalls(add) {
  const A = "confirmMemberCardIssue";
  const settled = [jw(P.details, attachedDetails())];
  const ready = [jw(P.details, details()), jw(P.info, takeInfo(3, 1, 1))];
  const pending = [jw(P.details, details()), jw(P.info, takeInfo(3, 1, 0))];
  add("buy_attached", A, issueConfirm(), { steps: [...exhaustedReads(), ...purchase(), ...settled] });
  add("buy_ready_then_confirm", A, issueConfirm(), {
    steps: [...exhaustedReads(), ...purchase(), ...ready, jw(P.confirm, done("Đã gắn"))],
  });
  add("buy_second_round_attached", A, issueConfirm(), {
    steps: [...exhaustedReads(), ...purchase(), ...pending, ...settled],
  });
  add("buy_never_settles", A, issueConfirm(), {
    steps: [...exhaustedReads(), ...purchase(), ...pending, ...pending, ...pending, ...pending, ...pending],
  });
  add("buy_settle_disabled", A, issueConfirm(), {
    steps: [...exhaustedReads(), ...purchase(), jw(P.details, details({ isEnabled: false }))],
  });
  add("buy_settle_info_invalid", A, issueConfirm(), {
    steps: [...exhaustedReads(), ...purchase(), jw(P.details, details()), jw(P.info, jwOk({}))],
  });
  add("buy_settle_network", A, issueConfirm(), {
    steps: [...exhaustedReads(), ...purchase(), jw(P.details, NETWORK)],
  });
  add("buy_level_missing", A, issueConfirm(), { steps: exhaustedReads({ details: details({ memberLevelId: null }) }) });
  add("buy_level_number", A, issueConfirm(), {
    steps: [
      ...exhaustedReads({ details: details({ memberLevelId: 7 }) }),
      ...purchase(), jw(P.details, attachedDetails()),
    ],
  });
  // Cấu hình bán thẻ: đúng một dòng, loại 1, giá không âm.
  add("buy_deposit_two_rows", A, issueConfirm(), {
    steps: [...exhaustedReads(), jw(P.deposit, jwOk([{ storeCategory: 1, amount: 1 }, { storeCategory: 1, amount: 2 }]))],
  });
  add("buy_deposit_empty", A, issueConfirm(), { steps: [...exhaustedReads(), jw(P.deposit, jwOk([]))] });
  add("buy_deposit_not_array", A, issueConfirm(), { steps: [...exhaustedReads(), jw(P.deposit, jwOk({ storeCategory: 1 }))] });
  add("buy_deposit_other_category", A, issueConfirm(), { steps: [...exhaustedReads(), jw(P.deposit, deposit({ storeCategory: 2 }))] });
  add("buy_deposit_category_text", A, issueConfirm(), {
    steps: [...exhaustedReads(), jw(P.deposit, deposit({ storeCategory: "1" })), jw(P.items, items()), ...purchase().slice(2), ...settled],
  });
  add("buy_deposit_amount_negative", A, issueConfirm(), { steps: [...exhaustedReads(), jw(P.deposit, deposit({ amount: -1 }))] });
  add("buy_deposit_amount_text", A, issueConfirm(), {
    steps: [...exhaustedReads(), jw(P.deposit, deposit({ amount: "12.5" })), ...purchase().slice(1), ...settled],
  });
  add("buy_deposit_amount_missing", A, issueConfirm(), { steps: [...exhaustedReads(), jw(P.deposit, deposit({ amount: undefined }))] });
  add("buy_deposit_amount_infinite", A, issueConfirm(), { steps: [...exhaustedReads(), jw(P.deposit, deposit({ amount: "Infinity" }))] });
  add("buy_deposit_row_not_object", A, issueConfirm(), { steps: [...exhaustedReads(), jw(P.deposit, jwOk([1]))] });
  // Mặt hàng: đúng một dòng; thuế; tổng 0 thì không giảm giá tay.
  add("buy_items_two", A, issueConfirm(), {
    steps: [...exhaustedReads(), jw(P.deposit, deposit()), jw(P.items, jwOk([{ goodsId: "a" }, { goodsId: "b" }]))],
  });
  add("buy_items_empty", A, issueConfirm(), { steps: [...exhaustedReads(), jw(P.deposit, deposit()), jw(P.items, jwOk([]))] });
  const buyWith = (depositResponse, itemsResponse) => [
    ...exhaustedReads(), jw(P.deposit, depositResponse), jw(P.items, itemsResponse), ...purchase().slice(2), ...settled,
  ];
  add("buy_free_card", A, issueConfirm(), { steps: buyWith(deposit({ amount: 0 }), items()) });
  add("buy_tax_missing", A, issueConfirm(), { steps: buyWith(deposit({ amount: 33333 }), items({ taxRate: undefined })) });
  add("buy_tax_text", A, issueConfirm(), { steps: buyWith(deposit({ amount: 10000 }), items({ taxRate: "10" })) });
  add("buy_tax_negative", A, issueConfirm(), { steps: buyWith(deposit({ amount: 10000 }), items({ taxRate: -5 })) });
  add("buy_tax_infinite", A, issueConfirm(), { steps: buyWith(deposit({ amount: 10000 }), items({ taxRate: "Infinity" })) });
  add("buy_tax_fraction", A, issueConfirm(), { steps: buyWith(deposit({ amount: 0.1 }), items({ taxRate: 7.5 })) });
  add("buy_amount_rounding", A, issueConfirm(), { steps: buyWith(deposit({ amount: 1.005 }), items({ taxRate: 0 })) });
  add("buy_amount_big", A, issueConfirm(), { steps: buyWith(deposit({ amount: 1e21 }), items({ taxRate: 10 })) });
  add("buy_item_has_qty", A, issueConfirm(), { steps: buyWith(deposit(), items({ qty: 5, extra: { a: 1 } })) });
  // Dòng hàng là mảng: `asRecord` coi như đối tượng rỗng, đơn chỉ còn `qty`.
  add("buy_items_row_array", A, issueConfirm(), { steps: buyWith(deposit({ amount: 10000 }), jwOk([["card-item-1"]])) });
  add("buy_item_not_object", A, issueConfirm(), { steps: buyWith(deposit(), jwOk(["card-item"])) });
  // Tạo đơn: mã đơn là chuỗi hay số.
  const toCreate = () => [...exhaustedReads(), jw(P.deposit, deposit()), jw(P.items, items())];
  add("buy_order_number_numeric", A, issueConfirm(), {
    steps: [...toCreate(), jw(P.create, orderCreated(778899)), ...purchase().slice(3), ...settled],
  });
  add("buy_order_number_missing", A, issueConfirm(), { steps: [...toCreate(), jw(P.create, jwOk(null))] });
  add("buy_order_number_object", A, issueConfirm(), { steps: [...toCreate(), jw(P.create, jwOk({ orderNumber: JW_ORDER }))] });
  add("buy_order_refused", A, issueConfirm(), { steps: [...toCreate(), jw(P.create, jwRefused("Không tạo được đơn"))] });
  add("buy_order_network", A, issueConfirm(), { steps: [...toCreate(), jw(P.create, NETWORK)] });
  // Sau khi có đơn: bước nào hỏng thì hủy đơn; hủy lỗi thì vẫn báo lỗi ban đầu.
  const afterOrder = [...toCreate(), jw(P.create, orderCreated())];
  const cancel = jw(P.cancel, done());
  add("buy_buycard_refused", A, issueConfirm(), { steps: [...afterOrder, jw(P.buycard, jwRefused("Thẻ đã có chủ")), cancel] });
  add("buy_buycard_network", A, issueConfirm(), { steps: [...afterOrder, jw(P.buycard, NETWORK), cancel] });
  add("buy_methods_no_cash", A, issueConfirm(), {
    steps: [...afterOrder, jw(P.buycard, done()), jw(P.methods, methods([METHODS[0]])), cancel],
  });
  add("buy_methods_not_array", A, issueConfirm(), {
    steps: [...afterOrder, jw(P.buycard, done()), jw(P.methods, jwOk(null)), cancel],
  });
  add("buy_methods_cash_id_number", A, issueConfirm(), {
    steps: [
      ...afterOrder, jw(P.buycard, done()),
      jw(P.methods, methods([{ methodId: 55, methodCode: "CashPaymentExecutor" }])),
      ...purchase().slice(5), ...settled,
    ],
  });
  add("buy_methods_cash_id_blank", A, issueConfirm(), {
    steps: [...afterOrder, jw(P.buycard, done()), jw(P.methods, methods([{ methodId: " ", methodCode: "CashPaymentExecutor" }])), cancel],
  });
  add("buy_methods_first_cash_wins", A, issueConfirm(), {
    steps: [
      ...afterOrder, jw(P.buycard, done()),
      jw(P.methods, methods([
        { methodId: "pm-cash-1", methodCode: " CashPaymentExecutor " }, { methodId: "pm-cash-2", methodCode: "CashPaymentExecutor" },
      ])),
      ...purchase().slice(5), ...settled,
    ],
  });
  const toPay = [...afterOrder, jw(P.buycard, done()), jw(P.methods, methods())];
  add("buy_pay_refused", A, issueConfirm(), { steps: [...toPay, jw(P.pay, jwRefused("Không thanh toán được")), cancel] });
  add("buy_refresh_unpaid", A, issueConfirm(), { steps: [...toPay, jw(P.pay, done()), jw(P.refresh, refreshed(2)), cancel] });
  add("buy_refresh_status_text", A, issueConfirm(), {
    steps: [...toPay, jw(P.pay, done()), jw(P.refresh, refreshed("3")), ...purchase().slice(7), ...settled],
  });
  add("buy_refresh_status_fraction", A, issueConfirm(), {
    steps: [...toPay, jw(P.pay, done()), jw(P.refresh, refreshed(3.6)), ...purchase().slice(7), ...settled],
  });
  add("buy_refresh_data_null", A, issueConfirm(), { steps: [...toPay, jw(P.pay, done()), jw(P.refresh, jwOk(null)), cancel] });
  const toComplete = [...toPay, jw(P.pay, done()), jw(P.refresh, refreshed())];
  add("buy_complete_refused", A, issueConfirm(), { steps: [...toComplete, jw(P.complete, jwRefused("Đơn đã khóa")), cancel] });
  add("buy_complete_network", A, issueConfirm(), { steps: [...toComplete, jw(P.complete, NETWORK), cancel] });
  add("buy_cancel_fails", A, issueConfirm(), {
    steps: [...toComplete, jw(P.complete, jwRefused("Đơn đã khóa")), jw(P.cancel, jwRefused("Không hủy được"))],
  });
  add("buy_cancel_network", A, issueConfirm(), {
    steps: [...toPay, jw(P.pay, NETWORK), jw(P.cancel, NETWORK)],
  });
  add("buy_then_confirm_refused", A, issueConfirm(), {
    steps: [...exhaustedReads(), ...purchase(), ...ready, jw(P.confirm, jwRefused("Hết suất"))],
  });
  add("buy_serial_changed_before_buy", A, issueConfirm(), { steps: exhaustedReads({ check: takeCheck("DSN-X") }) });
  add("buy_without_serial", A, without(issueConfirm(), "dynamicSerialNo"), {
    steps: [...exhaustedReads({ check: jwOk(null) }), ...purchase(), ...ready, jw(P.confirm, done())],
  });
}

// ---------- Gỡ thẻ ----------

const hmac = (prefix, payload) => nodeCrypto.createHmac("sha256", HK.key).update(`${prefix}:${payload}`).digest("hex");
/** Chữ ký bản xem trước như JPOS ký (khóa giả HK_API_KEY): phần dữ liệu viết tay để thử các chỗ kiểm. */
const signed = (prefix, payloadText) => `${payloadText}.${hmac(prefix, payloadText)}`;
const signedJson = (prefix, value) => signed(prefix, Buffer.from(JSON.stringify(value)).toString("base64url"));
const returnToken = (value) => signedJson("jpos-card-return", value);
const recoveryToken = (value) => signedJson("partner-recovery", value);

const AN_CHIP = "0411223344";
const AN_OWNER = {
  uid: AN, mid: AN_MID, memberCode: "CARD-AN-1", cardUuid: AN_CHIP, memberCardId: "link-an-1", fullName: "Nguyễn Văn An",
  phone: AN_PHONE, memberLevelType: 1, shopId: SHOP,
};
const ownerToken = (overrides = {}, owner = {}) => returnToken({
  userId: "user-1", warehouseId: WAREHOUSE, owner: { ...AN_OWNER, ...owner }, expiresAt: NOW + 60 * MINUTE_MS, ...overrides,
});
const JOB = "11111111-2222-4333-8444-555555555555";
const JOB_2 = "22222222-3333-4444-8555-666666666666";
const previewInput = (overrides = {}) => scope({ memberCode: "CARD-AN-1", cardUuid: AN_CHIP, ...overrides });
const returnCard = (overrides = {}) => ({ memberCode: "CARD-AN-1", cardUuid: AN_CHIP, previewToken: ownerToken(), ...overrides });
const createInput = (cards = [returnCard()], overrides = {}) => scope({ jobId: JOB, cards, ...overrides });
const NOT_FOUND_MESSAGE = "Không tìm thấy thông tin thành viên";
/** Tìm chủ thẻ theo mã thẻ (isReadCard) rồi xem chi tiết. */
const ownerSteps = (listResponse = memberList(), detailsResponse = details()) => [
  jw(P.list, listResponse), jw(P.details, detailsResponse),
];

function previewReturnCalls(add) {
  const A = "previewMemberCardReturn";
  add("return_preview_ready", A, previewInput(), { steps: ownerSteps() });
  add("return_preview_admin", A, previewInput(), { uid: "user-4", steps: ownerSteps() });
  add("return_preview_return_only_role", A, previewInput(), { uid: "user-5", steps: ownerSteps() });
  add("return_preview_text_permission", A, previewInput(), { uid: "user-8" });
  add("return_preview_global_role", A, previewInput(), { uid: "user-11", steps: ownerSteps() });
  add("return_preview_viewer", A, previewInput(), { uid: "user-2" });
  add("return_preview_suspended", A, previewInput(), { uid: "user-9" });
  add("return_preview_chip_lower", A, previewInput({ cardUuid: "0411223344abcd" }), {
    steps: ownerSteps(memberList(), details({ memberCardOutputs: [{ memberCode: "CARD-AN-1", icCard: "0411223344ABCD", memberCardId: "l" }] })),
  });
  add("return_preview_hk_chip_lower", A, previewInput({ cardUuid: "0411223344ABCD" }), {
    steps: ownerSteps(memberList(), details({ memberCardOutputs: [{ memberCode: "CARD-AN-1", icCard: "0411223344abcd", memberCardId: "l" }] })),
  });
  add("return_preview_shop_text", A, previewInput({ shopId: "101" }), { steps: ownerSteps() });
  add("return_preview_shop_other", A, previewInput({ shopId: OTHER_SHOP }));
  add("return_preview_shop_unset", A, previewInput(), { shopId: null });
  add("return_preview_warehouse_long", A, previewInput({ warehouseId: "w".repeat(129) }));
  add("return_preview_warehouse_missing", A, without(previewInput(), "warehouseId"));
  add("return_preview_code_bad", A, previewInput({ memberCode: "CARD AN" }));
  add("return_preview_code_long", A, previewInput({ memberCode: "C".repeat(65) }));
  add("return_preview_code_padded", A, previewInput({ memberCode: " CARD-AN-1 " }), { steps: ownerSteps() });
  add("return_preview_chip_short", A, previewInput({ cardUuid: "0411223" }));
  add("return_preview_chip_not_hex", A, previewInput({ cardUuid: "0411223344XY" }));
  add("return_preview_chip_number", A, previewInput({ cardUuid: 411223344 }));
  // Chủ thẻ: không có thì thẻ đang rảnh (vẫn hỏi take/check).
  add("return_preview_free", A, previewInput(), {
    steps: [jw(P.list, jwRefused(NOT_FOUND_MESSAGE)), jw(P.check, takeCheck())],
  });
  add("return_preview_free_chinese", A, previewInput(), {
    steps: [jw(P.list, jwRefused("未找到会员信息")), jw(P.check, takeCheck())],
  });
  add("return_preview_free_chinese_other", A, previewInput(), {
    steps: [jw(P.list, jwRefused("没有找到会员信息.")), jw(P.check, takeCheck())],
  });
  // Dấu chấm kiểu Trung "。" không khớp biểu thức của JPOS: lỗi từ chối đi thẳng ra máy POS.
  add("return_preview_chinese_full_stop", A, previewInput(), {
    steps: [jw(P.list, jwRefused("未找到会员信息。"))],
  });
  add("return_preview_free_english_case", A, previewInput(), {
    steps: [jw(P.list, jwRefused(" member information NOT found ")), jw(P.check, takeCheck())],
  });
  add("return_preview_free_empty_list", A, previewInput(), {
    steps: [jw(P.list, memberList([])), jw(P.check, takeCheck())],
  });
  add("return_preview_free_check_refused", A, previewInput(), {
    steps: [jw(P.list, memberList([])), jw(P.check, jwRefused("Thẻ bị khóa"))],
  });
  add("return_preview_list_refused_other", A, previewInput(), { steps: [jw(P.list, jwRefused("Hệ thống bận"))] });
  add("return_preview_list_not_array", A, previewInput(), { steps: [jw(P.list, jwOk({}))] });
  add("return_preview_list_network", A, previewInput(), { steps: [jw(P.list, NETWORK)] });
  add("return_preview_two_owners_one_match", A, previewInput(), {
    steps: ownerSteps(memberList([entry({ memberAcctId: "x", memberCode: "X" }), entry()])),
  });
  add("return_preview_two_owners_no_match", A, previewInput(), {
    steps: [jw(P.list, memberList([entry({ memberCode: "X" }), entry({ memberCode: "Y" })]))],
  });
  add("return_preview_single_other_code", A, previewInput(), {
    steps: ownerSteps(memberList([entry({ memberCode: "CARD-KHAC" })])),
  });
  add("return_preview_acct_number", A, previewInput(), { steps: [jw(P.list, memberList([entry({ memberAcctId: 5 })]))] });
  add("return_preview_details_other_shop", A, previewInput(), { steps: ownerSteps(memberList(), details({ shopId: OTHER_SHOP })) });
  add("return_preview_details_shop_missing", A, previewInput(), {
    steps: ownerSteps(memberList([entry({ shopId: "101" })]), details({ shopId: undefined })),
  });
  add("return_preview_details_shop_both_missing", A, previewInput(), {
    steps: ownerSteps(memberList([entry({ shopId: undefined })]), details({ shopId: null })),
  });
  add("return_preview_card_missing", A, previewInput(), {
    steps: ownerSteps(memberList(), details({ memberCardOutputs: [{ memberCode: "CARD-KHAC", icCard: "1" }] })),
  });
  add("return_preview_card_chip_number", A, previewInput(), {
    steps: ownerSteps(memberList(), details({ memberCardOutputs: [{ memberCode: "CARD-AN-1", icCard: 411223344 }] })),
  });
  add("return_preview_outputs_missing", A, previewInput(), { steps: ownerSteps(memberList(), details({ memberCardOutputs: null })) });
  add("return_preview_chip_differs", A, previewInput({ cardUuid: "FFFF0000" }), { steps: ownerSteps() });
  add("return_preview_mid_from_list", A, previewInput(), {
    steps: ownerSteps(memberList([entry({ memberId: "MID-LIST" })]), details({ memberId: undefined })),
  });
  add("return_preview_mid_missing", A, previewInput(), {
    steps: ownerSteps(memberList([entry({ memberId: undefined })]), details({ memberId: undefined })),
  });
  add("return_preview_mid_number", A, previewInput(), { steps: ownerSteps(memberList(), details({ memberId: 9988 })) });
  add("return_preview_mid_symbols", A, previewInput(), { steps: ownerSteps(memberList(), details({ memberId: "MID AN" })) });
  add("return_preview_uid_symbols", A, previewInput(), {
    steps: ownerSteps(memberList([entry({ memberAcctId: "uid an" })]), details()),
  });
  add("return_preview_link_from_id", A, previewInput(), {
    steps: ownerSteps(memberList(), details({ memberCardOutputs: [{ memberCode: "CARD-AN-1", icCard: AN_CHIP, id: 77 }] })),
  });
  add("return_preview_link_missing", A, previewInput(), {
    steps: ownerSteps(memberList(), details({ memberCardOutputs: [{ memberCode: "CARD-AN-1", icCard: AN_CHIP }] })),
  });
  add("return_preview_link_null_id", A, previewInput(), {
    steps: ownerSteps(memberList(), details({ memberCardOutputs: [{ memberCode: "CARD-AN-1", icCard: AN_CHIP, memberCardId: null, id: "x" }] })),
  });
  add("return_preview_level_special", A, previewInput(), { steps: ownerSteps(memberList(), details({ memberLevelType: 2 })) });
  add("return_preview_level_text", A, previewInput(), { steps: ownerSteps(memberList(), details({ memberLevelType: "1" })) });
  add("return_preview_level_from_list", A, previewInput(), {
    steps: ownerSteps(memberList([entry({ memberLevelType: 1 })]), details({ memberLevelType: undefined })),
  });
  add("return_preview_disabled_member", A, previewInput(), { steps: ownerSteps(memberList(), details({ isEnabled: false })) });
  add("return_preview_names_from_list", A, previewInput(), {
    steps: ownerSteps(memberList([entry({ realName: "Tên Trong Danh Sách", phone: 900000011 })]), details({ realName: undefined, phone: undefined })),
  });
  add("return_preview_names_missing", A, previewInput(), {
    steps: ownerSteps(memberList([entry({ realName: undefined, phone: undefined })]), details({ realName: undefined, phone: null })),
  });
  // Hồ sơ trong POS: khác cửa hàng, khác điểm bán (trừ hồ sơ nhập chưa gán điểm bán).
  add("return_preview_local_other_warehouse", A, previewInput({ memberCode: "CARD-EM-1" }), {
    steps: ownerSteps(
      memberList([entry({ memberAcctId: EM, memberCode: "CARD-EM-1" })]),
      details({ memberAcctId: EM, memberCardOutputs: [{ memberCode: "CARD-EM-1", icCard: AN_CHIP, memberCardId: "l-em" }] }),
    ),
  });
  add("return_preview_local_imported", A, previewInput({ memberCode: "CARD-CHI-1" }), {
    steps: ownerSteps(
      memberList([entry({ memberAcctId: CHI, memberCode: "CARD-CHI-1" })]),
      details({ memberAcctId: CHI, memberCardOutputs: [{ memberCode: "CARD-CHI-1", icCard: AN_CHIP, memberCardId: "l-chi" }] }),
    ),
  });
  add("return_preview_local_other_shop", A, previewInput({ memberCode: "CARD-DUNG-1" }), {
    steps: ownerSteps(
      memberList([entry({ memberAcctId: DUNG, memberCode: "CARD-DUNG-1" })]),
      details({ memberAcctId: DUNG, memberCardOutputs: [{ memberCode: "CARD-DUNG-1", icCard: AN_CHIP, memberCardId: "l-d" }] }),
    ),
  });
  add("return_preview_local_missing", A, previewInput({ memberCode: "CARD-BINH-1" }), {
    steps: ownerSteps(
      memberList([entry({ memberAcctId: BINH, memberCode: "CARD-BINH-1" })]),
      details({ memberAcctId: BINH, memberCardOutputs: [{ memberCode: "CARD-BINH-1", icCard: AN_CHIP, memberCardId: "l-b" }] }),
    ),
  });
  add("return_preview_local_shop_text", A, previewInput(), {
    set: { [memberPath(AN)]: member(AN, {}, { shopId: "101" }) }, steps: ownerSteps(),
  });
  add("return_preview_key_missing", A, previewInput(), { steps: ownerSteps(), noKey: true });
}

function createReturnCalls(add) {
  const A = "createMemberCardReturnJob";
  add("return_create_one", A, createInput());
  add("return_create_two", A, createInput([
    returnCard(),
    returnCard({
      memberCode: "CARD-AN-2", cardUuid: "0455667788",
      previewToken: ownerToken({}, { memberCode: "CARD-AN-2", cardUuid: "0455667788", memberCardId: "link-an-2" }),
    }),
  ]));
  add("return_create_job_upper", A, createInput([returnCard()], { jobId: JOB.toUpperCase() }));
  add("return_create_job_letters_upper", A, createInput([returnCard()], { jobId: "ABCDEF01-2222-4333-8444-555555555555" }));
  add("return_create_job_bad", A, createInput([returnCard()], { jobId: "job-1" }));
  add("return_create_job_number", A, createInput([returnCard()], { jobId: 12345 }));
  add("return_create_cards_empty", A, createInput([]));
  add("return_create_cards_not_array", A, createInput(returnCard()));
  add("return_create_cards_101", A, createInput(Array.from({ length: 101 }, () => returnCard())));
  add("return_create_card_null", A, createInput([null]));
  add("return_create_card_text", A, createInput(["CARD-AN-1"]));
  add("return_create_duplicate", A, createInput([returnCard(), returnCard()]));
  add("return_create_duplicate_chip", A, createInput([
    returnCard(),
    returnCard({ memberCode: "CARD-AN-2", previewToken: ownerToken({}, { memberCode: "CARD-AN-2" }) }),
  ]));
  add("return_create_chip_lower", A, createInput([returnCard({ cardUuid: AN_CHIP.toLowerCase() })]));
  add("return_create_chip_letters_lower", A, createInput([returnCard({
    cardUuid: "0411223344abcd", previewToken: ownerToken({}, { cardUuid: "0411223344ABCD" }),
  })]));
  add("return_create_chip_number", A, createInput([returnCard({ cardUuid: 411223344 })]));
  add("return_create_extra_fields", A, createInput([{ note: "x", ...returnCard(), position: 1 }]));
  add("return_create_viewer", A, createInput(), { uid: "user-2" });
  add("return_create_key_missing", A, createInput(), { noKey: true });
  // Chữ ký bản xem trước: thiếu, sai dạng, sai chữ ký, hết hạn, khác người, điểm bán, cửa hàng, thẻ.
  const tokenCases = {
    token_missing: returnCard({ previewToken: undefined }),
    token_number: returnCard({ previewToken: 7 }),
    token_one_part: returnCard({ previewToken: "abc" }),
    token_three_parts: returnCard({ previewToken: `${ownerToken()}.x` }),
    token_sign_upper: returnCard({ previewToken: ownerToken().replace(/\.(.*)$/, (_m, s) => `.${s.toUpperCase()}`) }),
    token_sign_wrong: returnCard({ previewToken: ownerToken().replace(/\.(.).*$/, (_m, s) => `.${s}${"0".repeat(63)}`) }),
    token_payload_long: returnCard({ previewToken: signed("jpos-card-return", "a".repeat(8001)) }),
    token_payload_8000: returnCard({ previewToken: signed("jpos-card-return", "a".repeat(8000)) }),
    token_not_json: returnCard({ previewToken: signed("jpos-card-return", Buffer.from("{not json").toString("base64url")) }),
    token_json_null: returnCard({ previewToken: signed("jpos-card-return", Buffer.from("null").toString("base64url")) }),
    token_owner_missing: returnCard({ previewToken: returnToken({ userId: "user-1", warehouseId: WAREHOUSE, expiresAt: NOW + MINUTE_MS }) }),
    token_expired: returnCard({ previewToken: ownerToken({ expiresAt: NOW - 1 }) }),
    token_expires_now: returnCard({ previewToken: ownerToken({ expiresAt: NOW }) }),
    token_other_user: returnCard({ previewToken: ownerToken({ userId: "user-4" }) }),
    token_other_warehouse: returnCard({ previewToken: ownerToken({ warehouseId: OTHER_WAREHOUSE }) }),
    token_other_shop: returnCard({ previewToken: ownerToken({}, { shopId: OTHER_SHOP }) }),
    token_shop_text: returnCard({ previewToken: ownerToken({}, { shopId: "101" }) }),
    token_other_code: returnCard({ memberCode: "CARD-AN-9" }),
    token_other_chip: returnCard({ cardUuid: "FFFF0000" }),
    token_other_prefix: returnCard({ previewToken: signedJson("partner-recovery", { userId: "user-1" }) }),
    token_base64_symbols: returnCard({
      previewToken: signed("jpos-card-return", `${Buffer.from(JSON.stringify({
        userId: "user-1", warehouseId: WAREHOUSE, owner: AN_OWNER, expiresAt: NOW + MINUTE_MS,
      })).toString("base64url")}*`),
    }),
    token_base64_padded: returnCard({
      previewToken: signed("jpos-card-return", Buffer.from(JSON.stringify({
        userId: "user-1", warehouseId: WAREHOUSE, owner: AN_OWNER, expiresAt: NOW + MINUTE_MS,
      })).toString("base64")),
    }),
    token_expiry_text: returnCard({ previewToken: ownerToken({ expiresAt: String(NOW + MINUTE_MS) }) }),
    token_unicode_name: returnCard({ previewToken: ownerToken({}, { fullName: "Đặng Thị Ánh 🌸" }) }),
  };
  for (const [name, card] of Object.entries(tokenCases)) add(`return_create_${name}`, A, createInput([card]));
  add("return_create_second_card_bad", A, createInput([
    returnCard(), returnCard({ memberCode: "CARD-AN-2", cardUuid: "0455667788", previewToken: "x.y" }),
  ]));
}

function existingReturnCalls(add) {
  const A = "createMemberCardReturnJob";
  add("return_create_repeat_same", A, createInput(), { base: "jobs" });
  add("return_create_repeat_other_cards", A, createInput([returnCard({ note: 1 })]), { base: "jobs" });
  add("return_create_repeat_other_user", A, createInput(), { base: "jobs", uid: "user-4" });
  add("return_create_repeat_bad_token", A, createInput([returnCard({ previewToken: "x" })]), { base: "jobs" });
  add("return_create_other_job", A, createInput([returnCard()], { jobId: JOB_2 }), { base: "jobs" });
  const F = "fetchMemberCardReturnJob";
  add("return_fetch_ok", F, scope({ jobId: JOB }), { base: "jobs" });
  // Máy đăng ký với mã điểm bán dài hơn 128 ký tự: khung cho qua, lô gỡ thẻ báo điểm bán không hợp lệ.
  add("return_fetch_warehouse_long", F, scope({ jobId: JOB, warehouseId: "w".repeat(129) }), {
    base: "jobs", set: { [`pos_devices/${DEVICE}`]: device(DEVICE, { warehouse_id: "w".repeat(129) }) },
  });
  add("return_fetch_missing", F, scope({ jobId: JOB_2 }), { base: "jobs" });
  add("return_fetch_bad_id", F, scope({ jobId: "x" }), { base: "jobs" });
  add("return_fetch_letters_upper", F, scope({ jobId: "ABCDEF01-2222-4333-8444-555555555555" }), { base: "jobs" });
  add("return_fetch_id_missing", F, scope(), { base: "jobs" });
  add("return_fetch_id_number", F, scope({ jobId: 7 }), { base: "jobs" });
  add("return_fetch_other_warehouse_job", F, scope({ jobId: JOB }), {
    base: "jobs", set: { [jobPath(JOB)]: { ...jobDocument(), warehouseId: OTHER_WAREHOUSE } },
  });
  add("return_fetch_other_shop_job", F, scope({ jobId: JOB }), {
    base: "jobs", set: { [jobPath(JOB)]: { ...jobDocument(), shopId: OTHER_SHOP } },
  });
  add("return_fetch_viewer", F, scope({ jobId: JOB }), { base: "jobs", uid: "user-2" });
  const C = "controlMemberCardReturnJob";
  add("return_control_pause", C, scope({ jobId: JOB, action: "PAUSE" }), { base: "jobs" });
  add("return_control_retry_queued", C, scope({ jobId: JOB, action: "RETRY" }), { base: "jobs" });
  add("return_control_bad_action", C, scope({ jobId: JOB, action: "STOP" }), { base: "jobs" });
  add("return_control_action_missing", C, scope({ jobId: JOB }), { base: "jobs" });
  add("return_control_missing_job", C, scope({ jobId: JOB_2, action: "PAUSE" }), { base: "jobs" });
  add("return_control_retry_review", C, scope({ jobId: JOB, action: "RETRY" }), { set: { [jobPath(JOB)]: reviewJob() } });
  add("return_control_retry_lease_active", C, scope({ jobId: JOB, action: "RETRY" }), {
    set: { [jobPath(JOB)]: reviewJob({ lease: { token: "w", expiresAt: NOW + 1 } }) },
  });
  add("return_control_retry_lease_expired", C, scope({ jobId: JOB, action: "RETRY" }), {
    set: { [jobPath(JOB)]: reviewJob({ lease: { token: "w", expiresAt: NOW } }) },
  });
  add("return_control_pause_lease_active", C, scope({ jobId: JOB, action: "PAUSE" }), {
    set: { [jobPath(JOB)]: reviewJob({ lease: { token: "w", expiresAt: NOW + MINUTE_MS }, status: "RUNNING" }) },
  });
  add("return_control_retry_lease_text", C, scope({ jobId: JOB, action: "RETRY" }), {
    set: { [jobPath(JOB)]: reviewJob({ lease: { token: "w", expiresAt: String(NOW + MINUTE_MS) } }) },
  });
  add("return_control_viewer", C, scope({ jobId: JOB, action: "PAUSE" }), { base: "jobs", uid: "user-2" });
}

/** Lô gỡ thẻ viết tay (như việc nền để lại): các thẻ ở nhiều trạng thái. */
function jobDocument(overrides = {}) {
  return {
    jobId: JOB, requestHash: sha256("[]"), shopId: SHOP, warehouseId: WAREHOUSE, createdBy: "user-1", deviceId: DEVICE,
    status: "QUEUED", items: [], lease: null, createdAt: "2026-12-13T03:00:00.000Z", updatedAt: "2026-12-13T03:00:00.000Z",
    ...overrides,
  };
}

function reviewJob(overrides = {}) {
  const item = (operation, fields) => ({
    operationId: op(operation), owner: AN_OWNER, state: "NEEDS_REVIEW", attempts: 3, lastError: "HK lỗi", ...fields,
  });
  return jobDocument({
    status: "NEEDS_REVIEW",
    items: [
      item(501, { knownRejected: true, mutationSent: true }),
      item(502, { mutationSent: false }),
      item(503, { mutationSent: true }),
      item(504, {}),
      { ...item(505, {}), state: "COMPLETED", completedAt: "2026-12-13T04:00:00.000Z" },
      { ...item(506, { mutationSent: true }), state: "UNKNOWN" },
    ],
    ...overrides,
  });
}

// ---------- Khôi phục thẻ đối tác ----------

const recoveryInputOf = (overrides = {}) => scope({ memberCode: PCODE, cardUuid: PCHIP, ...overrides });
/** Bản ghi khôi phục PCARD-0002 đang chạy (`RUNNING`) thay cho đang chờ. */
const RUNNING_RECOVERY = () => ({
  [recoveryPath(SHOP, PCODE_QUEUED)]: recovery(PCODE_QUEUED, "B1B2C3D4", {
    state: "RUNNING", requestedBy: "user-1", warehouseId: WAREHOUSE, deviceId: DEVICE, error: null,
    updatedAt: "2026-12-13T03:00:00.000Z",
  }),
});
const giangDetails = (overrides = {}) => details({
  memberAcctId: GIANG, memberId: "MID-GIANG", realName: "Trương Giang Mới", phone: "0900000017", coinBal2: 120,
  memberCardOutputs: [{ memberCode: PCODE, icCard: PCHIP.toLowerCase(), memberCardId: "l-g" }], ...overrides,
});
const freeCard = () => jw(P.list, jwRefused(NOT_FOUND_MESSAGE));
const RECOVERY_ID = sha256(`${SHOP}:${PCODE}`);
const recoveryTokenOf = (overrides = {}) => recoveryToken({
  actor: "user-1", shopId: SHOP, warehouseId: WAREHOUSE, memberCode: PCODE, cardUuid: PCHIP, uid: GIANG,
  expires: NOW + 5 * MINUTE_MS, ...overrides,
});

function recoveryCalls(add) {
  const D = "detectPartnerCardRecovery";
  add("detect_unknown_card", D, recoveryInputOf({ memberCode: "PCARD-9999" }));
  add("detect_ready_attached", D, recoveryInputOf(), { steps: [freeCard(), jw(P.details, giangDetails())] });
  add("detect_ready_detached", D, recoveryInputOf(), {
    steps: [freeCard(), jw(P.details, giangDetails({ memberCardOutputs: [] })), jw(P.check, takeCheck())],
  });
  add("detect_detached_serial_blank", D, recoveryInputOf(), {
    steps: [freeCard(), jw(P.details, giangDetails({ memberCardOutputs: [] })), jw(P.check, takeCheck(""))],
  });
  add("detect_detached_serial_number", D, recoveryInputOf(), {
    steps: [freeCard(), jw(P.details, giangDetails({ memberCardOutputs: [] })), jw(P.check, takeCheck(12))],
  });
  add("detect_chip_lower", D, recoveryInputOf({ cardUuid: PCHIP.toLowerCase() }), {
    steps: [freeCard(), jw(P.details, giangDetails())],
  });
  add("detect_chip_differs", D, recoveryInputOf({ cardUuid: "FFFF0000" }));
  add("detect_linked", D, recoveryInputOf(), { steps: [jw(P.list, memberList([entry({ memberAcctId: "uid-moi" })]))] });
  add("detect_list_empty", D, recoveryInputOf(), { steps: [jw(P.list, memberList([])), jw(P.details, giangDetails())] });
  add("detect_list_malformed", D, recoveryInputOf(), { steps: [jw(P.list, memberList([entry(), { memberAcctId: " " }]))] });
  add("detect_list_entry_null", D, recoveryInputOf(), { steps: [jw(P.list, memberList([null]))] });
  add("detect_list_not_array", D, recoveryInputOf(), { steps: [jw(P.list, jwOk(null))] });
  add("detect_list_refused_other", D, recoveryInputOf(), { steps: [jw(P.list, jwRefused("Bận"))] });
  add("detect_list_network", D, recoveryInputOf(), { steps: [jw(P.list, NETWORK)] });
  add("detect_no_permission", D, recoveryInputOf(), { uid: "user-2", steps: [freeCard()] });
  add("detect_return_only_role", D, recoveryInputOf(), { uid: "user-5", steps: [freeCard()] });
  add("detect_queued", D, recoveryInputOf({ memberCode: PCODE_QUEUED, cardUuid: "B1B2C3D4" }), { steps: [freeCard()] });
  add("detect_completed", D, recoveryInputOf({ memberCode: PCODE_DONE, cardUuid: "C1C2C3C4" }), { steps: [freeCard()] });
  add("detect_needs_review", D, recoveryInputOf({ memberCode: PCODE_REVIEW, cardUuid: "D1D2D3D4" }), {
    steps: [freeCard(), jw(P.details, giangDetails({ memberCardOutputs: [{ memberCode: PCODE_REVIEW, icCard: "D1D2D3D4" }] }))],
  });
  add("detect_old_schema", D, recoveryInputOf({ memberCode: PCODE_OLD, cardUuid: "E1E2E3E4" }));
  add("detect_owner_changed", D, recoveryInputOf(), { steps: [freeCard(), jw(P.details, giangDetails({ memberAcctId: "uid-khac" }))] });
  add("detect_owner_mid_changed", D, recoveryInputOf(), { steps: [freeCard(), jw(P.details, giangDetails({ memberId: "MID-X" }))] });
  add("detect_owner_other_shop", D, recoveryInputOf(), { steps: [freeCard(), jw(P.details, giangDetails({ shopId: "102" }))] });
  add("detect_owner_shop_text", D, recoveryInputOf(), {
    steps: [freeCard(), jw(P.details, giangDetails({ shopId: "101", memberLevelType: "1" }))],
  });
  add("detect_owner_special_level", D, recoveryInputOf(), { steps: [freeCard(), jw(P.details, giangDetails({ memberLevelType: 3 }))] });
  add("detect_owner_outputs_missing", D, recoveryInputOf(), {
    steps: [freeCard(), jw(P.details, giangDetails({ memberCardOutputs: undefined }))],
  });
  add("detect_owner_enabled_text", D, recoveryInputOf(), { steps: [freeCard(), jw(P.details, giangDetails({ isEnabled: "true" }))] });
  add("detect_owner_disabled", D, recoveryInputOf(), {
    steps: [freeCard(), jw(P.details, giangDetails({ isEnabled: false, coinBal2: undefined }))],
  });
  add("detect_owner_other_card", D, recoveryInputOf(), {
    steps: [freeCard(), jw(P.details, giangDetails({ memberCardOutputs: [{ memberCode: "KHAC", icCard: PCHIP }] }))],
  });
  add("detect_owner_two_cards", D, recoveryInputOf(), {
    steps: [freeCard(), jw(P.details, giangDetails({
      memberCardOutputs: [{ memberCode: PCODE, icCard: PCHIP }, { memberCode: PCODE, icCard: PCHIP }],
    })), jw(P.check, takeCheck())],
  });
  add("detect_owner_points_text", D, recoveryInputOf(), {
    steps: [freeCard(), jw(P.details, giangDetails({ coinBal2: "12.5", realName: null, phone: 900000017 }))],
  });
  add("detect_owner_points_word", D, recoveryInputOf(), { steps: [freeCard(), jw(P.details, giangDetails({ coinBal2: "nhiều" }))] });
  add("detect_details_null", D, recoveryInputOf(), { steps: [freeCard(), jw(P.details, jwOk(null))] });
  add("detect_details_refused", D, recoveryInputOf(), { steps: [freeCard(), jw(P.details, jwRefused("Lỗi"))] });
  add("detect_input_bad_code", D, recoveryInputOf({ memberCode: "P CARD" }));
  add("detect_input_shop_text", D, recoveryInputOf({ shopId: "101" }));
  add("detect_input_warehouse_number", D, recoveryInputOf({ warehouseId: 7 }));
  add("detect_shop_unset", D, recoveryInputOf(), { shopId: null });
  add("detect_viewer_other_store", D, recoveryInputOf(), { uid: "user-3" });
  const V = "previewPartnerCardRecovery";
  add("recovery_preview_ready", V, recoveryInputOf(), { steps: [jw(P.details, giangDetails())] });
  add("recovery_preview_detached", V, recoveryInputOf(), {
    steps: [jw(P.details, giangDetails({ memberCardOutputs: [] })), jw(P.check, takeCheck())],
  });
  add("recovery_preview_unknown", V, recoveryInputOf({ memberCode: "PCARD-9999" }));
  add("recovery_preview_queued", V, recoveryInputOf({ memberCode: PCODE_QUEUED, cardUuid: "B1B2C3D4" }));
  add("recovery_preview_running", V, recoveryInputOf({ memberCode: PCODE_QUEUED, cardUuid: "B1B2C3D4" }), { set: RUNNING_RECOVERY() });
  add("recovery_preview_viewer", V, recoveryInputOf(), { uid: "user-2" });
  add("recovery_preview_text_permission", V, recoveryInputOf(), { uid: "user-8" });
  add("recovery_preview_key_missing", V, recoveryInputOf(), { noKey: true, steps: [jw(P.details, giangDetails())] });
  add("recovery_preview_check_refused", V, recoveryInputOf(), {
    steps: [jw(P.details, giangDetails({ memberCardOutputs: [] })), jw(P.check, jwRefused("Thẻ bị khóa"))],
  });
  const F = "fetchPartnerCardRecovery";
  add("recovery_fetch_ok", F, recoveryInputOf());
  add("recovery_fetch_queued", F, recoveryInputOf({ memberCode: PCODE_QUEUED, cardUuid: "B1B2C3D4" }));
  add("recovery_fetch_unknown", F, recoveryInputOf({ memberCode: "PCARD-9999" }));
  add("recovery_fetch_viewer", F, recoveryInputOf(), { uid: "user-2" });
  add("recovery_fetch_with_error_field", F, recoveryInputOf(), {
    set: { [recoveryPath(SHOP, PCODE)]: recovery(PCODE, PCHIP, { error: "Lỗi cũ", completedAt: "2026-12-01T00:00:00.000Z", extra: 1 }) },
  });
  const C = "confirmPartnerCardRecovery";
  const confirmInput = (overrides = {}) => recoveryInputOf({ previewToken: recoveryTokenOf(), ...overrides });
  add("recovery_confirm_ok", C, confirmInput());
  add("recovery_confirm_chip_lower", C, confirmInput({ cardUuid: PCHIP.toLowerCase() }));
  add("recovery_confirm_admin_token_other_actor", C, confirmInput(), { uid: "user-4" });
  add("recovery_confirm_token_missing", C, recoveryInputOf());
  add("recovery_confirm_token_expired", C, confirmInput({ previewToken: recoveryTokenOf({ expires: NOW - 1 }) }));
  add("recovery_confirm_token_expires_now", C, confirmInput({ previewToken: recoveryTokenOf({ expires: NOW }) }));
  add("recovery_confirm_token_other_uid", C, confirmInput({ previewToken: recoveryTokenOf({ uid: "uid-khac" }) }));
  add("recovery_confirm_token_other_warehouse", C, confirmInput({ previewToken: recoveryTokenOf({ warehouseId: OTHER_WAREHOUSE }) }));
  add("recovery_confirm_token_shop_text", C, confirmInput({ previewToken: recoveryTokenOf({ shopId: "101" }) }));
  add("recovery_confirm_token_three_parts", C, confirmInput({ previewToken: `${recoveryTokenOf()}.extra` }));
  add("recovery_confirm_token_not_json", C, confirmInput({ previewToken: signed("partner-recovery", "bm90IGpzb24") }));
  add("recovery_confirm_token_json_null", C, confirmInput({ previewToken: signed("partner-recovery", "bnVsbA") }));
  add("recovery_confirm_token_long", C, confirmInput({ previewToken: signed("partner-recovery", "a".repeat(4001)) }));
  add("recovery_confirm_token_wrong_sign", C, confirmInput({ previewToken: `${recoveryTokenOf().split(".")[0]}.${"a".repeat(64)}` }));
  add("recovery_confirm_token_card_prefix", C, confirmInput({ previewToken: signedJson("jpos-card-return", { actor: "user-1" }) }));
  add("recovery_confirm_token_number", C, confirmInput({ previewToken: 5 }));
  add("recovery_confirm_queued", C, recoveryInputOf({ memberCode: PCODE_QUEUED, cardUuid: "B1B2C3D4" }));
  add("recovery_confirm_running", C, recoveryInputOf({ memberCode: PCODE_QUEUED, cardUuid: "B1B2C3D4" }), { set: RUNNING_RECOVERY() });
  add("recovery_confirm_completed", C, recoveryInputOf({ memberCode: PCODE_DONE, cardUuid: "C1C2C3C4" }));
  add("recovery_confirm_review", C, recoveryInputOf({
    memberCode: PCODE_REVIEW, cardUuid: "D1D2D3D4",
    previewToken: recoveryTokenOf({ memberCode: PCODE_REVIEW, cardUuid: "D1D2D3D4" }),
  }));
  add("recovery_confirm_unknown", C, confirmInput({ memberCode: "PCARD-9999" }));
  add("recovery_confirm_viewer", C, confirmInput(), { uid: "user-2" });
  add("recovery_confirm_key_missing", C, confirmInput(), { noKey: true });
  const cardLock = lockPath(SHOP, PCODE);
  const accountLock = memberLockPath(GIANG);
  add("recovery_confirm_card_issue_locked", C, confirmInput(), {
    set: { [cardLock]: { kind: "ISSUE", token: "t", expiresAt: NOW + MINUTE_MS } },
  });
  add("recovery_confirm_issue_lock_expired", C, confirmInput(), {
    set: { [cardLock]: { kind: "ISSUE", token: "t", expiresAt: NOW } },
  });
  add("recovery_confirm_account_return_locked", C, confirmInput(), {
    set: { [accountLock]: { kind: "RETURN", recoveryId: "khac", token: "khac" } },
  });
  add("recovery_confirm_own_lock", C, confirmInput(), {
    set: { [accountLock]: { kind: "RETURN", recoveryId: RECOVERY_ID, token: RECOVERY_ID } },
  });
  add("recovery_confirm_lock_expiry_text", C, confirmInput(), {
    set: { [cardLock]: { kind: "ISSUE", token: "t", expiresAt: String(NOW + MINUTE_MS) } },
  });
  add("recovery_confirm_history_missing", C, confirmInput(), {
    set: { [recoveryPath(SHOP, PCODE)]: without(recovery(PCODE, PCHIP), "history") },
  });
  add("recovery_confirm_other_device", C, confirmInput(), { device: "device-1" });
}

// ---------- Gia hạn ----------

const BATCH_ROW = (id = "batch-1", limitTime = "2026-12-31 23:59:59", overrides = {}) => ({
  id, shopId: SHOP, shopName: "Cửa hàng số 1", limitTime, amount: 50, limitAmount: 20, enableAmount: 15,
  subBusinessName: "Nạp gói tháng", remark: "ghi chú", ...overrides,
});
const delays = (rows = [BATCH_ROW()], extra = {}) => jwOk(rows, extra);
const listInput = (overrides = {}) => scope({ uid: AN, category: 101, ...overrides });
const renewInput = (overrides = {}) => scope({
  uid: AN, category: 101, operationId: op(1), delayId: "batch-1", delayDate: "2027-01-31", remark: "Gia hạn cho khách",
  ...overrides,
});
const anDetails = (overrides = {}) => details(overrides);

function renewalListCalls(add) {
  const A = "getMemberRenewalBatches";
  add("renew_list_ok", A, listInput(), { steps: [jw(P.details, anDetails()), jw(P.delays, delays())] });
  add("renew_list_dates", A, listInput({ startDate: "2026-12-01", endDate: "2027-01-31", page: 2 }), {
    steps: [jw(P.details, anDetails()), jw(P.delays, delays(Array.from({ length: 60 }, (_v, i) => BATCH_ROW(`b-${i}`))))],
  });
  add("renew_list_paginated_totals", A, listInput(), {
    steps: [jw(P.details, anDetails()), jw(P.delays, delays([BATCH_ROW()], { totals: 120 }))],
  });
  add("renew_list_total_record", A, listInput({ page: 3 }), {
    steps: [jw(P.details, anDetails()), jw(P.delays, delays([BATCH_ROW()], { totalRecord: 101 }))],
  });
  add("renew_list_totals_negative", A, listInput(), {
    steps: [jw(P.details, anDetails()), jw(P.delays, delays([BATCH_ROW()], { totals: -1 }))],
  });
  add("renew_list_totals_fraction", A, listInput(), {
    steps: [jw(P.details, anDetails()), jw(P.delays, delays([BATCH_ROW()], { totals: 2.5 }))],
  });
  add("renew_list_totals_one_page", A, listInput(), {
    steps: [jw(P.details, anDetails()), jw(P.delays, delays([BATCH_ROW()], { totals: 50 }))],
  });
  add("renew_list_totals_text", A, listInput(), {
    steps: [jw(P.details, anDetails()), jw(P.delays, delays([BATCH_ROW()], { totals: "120" }))],
  });
  add("renew_list_totals_null_record", A, listInput(), {
    steps: [jw(P.details, anDetails()), jw(P.delays, delays([BATCH_ROW()], { totals: null, totalRecord: 7 }))],
  });
  add("renew_list_category_not_enabled", A, listInput({ category: 102 }), { steps: [jw(P.details, anDetails())] });
  add("renew_list_store_info_missing", A, listInput({ category: 120 }), {
    steps: [jw(P.details, anDetails({ memberStoreInfo: null })), jw(P.delays, delays())],
  });
  add("renew_list_store_info_text_category", A, listInput({ category: 104 }), {
    steps: [jw(P.details, anDetails({ memberStoreInfo: [{ storeCategory: "104" }, { storeCategory: 104 }, null, 5] })), jw(P.delays, delays())],
  });
  add("renew_list_time_coin", A, listInput({ category: 109 }), { steps: [jw(P.details, anDetails()), jw(P.delays, delays())] });
  add("renew_list_category_bad", A, listInput({ category: 3 }));
  add("renew_list_category_text", A, listInput({ category: "101" }));
  add("renew_list_date_bad", A, listInput({ startDate: "2026-02-30" }));
  add("renew_list_date_format", A, listInput({ endDate: "2026/12/01" }));
  add("renew_list_date_old", A, listInput({ startDate: "1999-12-31" }));
  add("renew_list_dates_reversed", A, listInput({ startDate: "2027-01-01", endDate: "2026-01-01" }));
  add("renew_list_dates_empty", A, listInput({ startDate: "", endDate: null }), { steps: [jw(P.details, anDetails()), jw(P.delays, delays())] });
  add("renew_list_page_zero", A, listInput({ page: 0 }));
  add("renew_list_page_text", A, listInput({ page: "2" }));
  add("renew_list_page_big", A, listInput({ page: 10001 }));
  add("renew_list_viewer", A, listInput(), { uid: "user-2" });
  add("renew_list_global_role", A, listInput(), { uid: "user-11", steps: [jw(P.details, anDetails()), jw(P.delays, delays())] });
  add("renew_list_text_permission", A, listInput(), { uid: "user-8" });
  add("renew_list_shop_unset", A, listInput(), { shopId: null });
  add("renew_list_other_shop", A, listInput({ shopId: OTHER_SHOP }));
  add("renew_list_profile_missing", A, listInput({ uid: BINH }));
  add("renew_list_profile_imported", A, listInput({ uid: CHI }));
  add("renew_list_profile_other_warehouse", A, listInput({ uid: EM }));
  add("renew_list_profile_other_shop", A, listInput({ uid: DUNG }));
  add("renew_list_profile_import_unassigned", A, listInput(), {
    set: { [memberPath(AN)]: member(AN, {}, { mid: AN_MID, memberCode: "CARD-AN-1", hkImportUnassigned: true }) },
  });
  add("renew_list_disabled", A, listInput(), { steps: [jw(P.details, anDetails({ isEnabled: false }))] });
  add("renew_list_member_id_missing", A, listInput(), { steps: [jw(P.details, anDetails({ memberId: undefined }))] });
  add("renew_list_enabled_missing", A, listInput(), { steps: [jw(P.details, anDetails({ isEnabled: undefined }))] });
  add("renew_list_enabled_text", A, listInput(), { steps: [jw(P.details, anDetails({ isEnabled: "true" }))] });
  add("renew_list_member_id_number", A, listInput(), { steps: [jw(P.details, anDetails({ memberId: 55 }))] });
  add("renew_list_account_other", A, listInput(), { steps: [jw(P.details, anDetails({ memberAcctId: "uid-khac" }))] });
  add("renew_list_account_missing", A, listInput(), {
    steps: [jw(P.details, anDetails({ memberAcctId: undefined })), jw(P.delays, delays())],
  });
  add("renew_list_details_refused", A, listInput(), { steps: [jw(P.details, jwRefused("Không có quyền"))] });
  add("renew_list_details_refused_blank", A, listInput(), { steps: [jw(P.details, jwRefused(" "))] });
  add("renew_list_details_success_missing", A, listInput(), { steps: [jw(P.details, jwRaw({ data: {} }))] });
  add("renew_list_details_http_500", A, listInput(), { steps: [jw(P.details, jwHttp(500))] });
  add("renew_list_details_not_json", A, listInput(), { steps: [jw(P.details, NOT_JSON)] });
  add("renew_list_details_body_reset_after_json", A, listInput(), { steps: [jw(P.details, bodyResetAfter(anDetails().body))] });
  add("renew_list_details_network", A, listInput(), { steps: [jw(P.details, NETWORK)] });
  add("renew_list_details_timeout", A, listInput(), { steps: [jw(P.details, TIMEOUT)] });
  add("renew_list_details_401", A, listInput(), {
    steps: [jw(P.details, jwHttp(401)), jw(P.managerLogin, jwOk({ token: "jw-manager-2" })), jw(P.details, anDetails()), jw(P.delays, delays())],
  });
  add("renew_list_details_401_twice", A, listInput(), {
    steps: [jw(P.details, jwHttp(401)), jw(P.managerLogin, jwOk({ token: "jw-manager-2" })), jw(P.details, jwHttp(401))],
  });
  add("renew_list_cold_login", A, listInput(), {
    jwCache: "cold", steps: [jw(P.managerLogin, jwOk({ token: "jw-manager-cold" })), jw(P.details, anDetails()), jw(P.delays, delays())],
  });
  add("renew_list_cold_login_fails", A, listInput(), { jwCache: "cold", steps: [jw(P.managerLogin, jwHttp(500))] });
  add("renew_list_delays_not_array", A, listInput(), { steps: [jw(P.details, anDetails()), jw(P.delays, jwOk({ rows: [] }))] });
  // Từng dòng khoản giá trị: hạn có múi giờ hay không, hết hạn, vĩnh viễn, số lượng, mã, cửa hàng.
  const rowCases = {
    expired: BATCH_ROW("b-exp", "2026-12-01 00:00:00"),
    expires_now: BATCH_ROW("b-now", "2026-12-14 10:00:00"),
    expires_soon: BATCH_ROW("b-soon", "2026-12-14 10:00:01"),
    zulu: BATCH_ROW("b-z", "2026-12-14T02:59:59Z"),
    offset: BATCH_ROW("b-o", "2026-12-14 09:00:00+0700"),
    offset_colon: BATCH_ROW("b-oc", "2026-12-14 11:00:00-01:00"),
    date_only: BATCH_ROW("b-d", "2026-12-20"),
    permanent: BATCH_ROW("b-p", "2099-12-31 23:59:59"),
    fifty_years: BATCH_ROW("b-50", "2076-12-31 23:59:59"),
    amount_text: BATCH_ROW("b-t", "2027-01-01 00:00:00", { amount: "12.5" }),
    amount_negative: BATCH_ROW("b-n", "2027-01-01 00:00:00", { amount: -1 }),
    amount_missing: BATCH_ROW("b-m", "2027-01-01 00:00:00", { amount: undefined }),
    limit_amount_used: BATCH_ROW("b-l", "2026-01-01 00:00:00", { limitAmount: "7" }),
    id_number: BATCH_ROW(77, "2027-01-01 00:00:00"),
    id_symbols: BATCH_ROW("b 1", "2027-01-01 00:00:00"),
    id_padded: BATCH_ROW(" b-pad ", "2027-01-01 00:00:00"),
    shop_text: BATCH_ROW("b-s", "2027-01-01 00:00:00", { shopId: "101" }),
    shop_fraction: BATCH_ROW("b-f", "2027-01-01 00:00:00", { shopId: 101.5 }),
    time_bad: BATCH_ROW("b-bad", "không rõ"),
    time_number: BATCH_ROW("b-num", 20270101),
    remark_fallback: BATCH_ROW("b-r", "2027-01-01 00:00:00", { subBusinessName: "  ", remark: " Ghi chú gốc " }),
    names_missing: BATCH_ROW("b-nm", "2027-01-01 00:00:00", { shopName: undefined, subBusinessName: undefined, remark: 5 }),
  };
  for (const [name, row] of Object.entries(rowCases)) {
    add(`renew_list_row_${name}`, A, listInput(), { steps: [jw(P.details, anDetails()), jw(P.delays, delays([row]))] });
  }
  add("renew_list_row_time_coin_enable_amount", A, listInput({ category: 109 }), {
    steps: [jw(P.details, anDetails()), jw(P.delays, delays([BATCH_ROW("b-tc", "2026-01-01 00:00:00", { enableAmount: "3" })]))],
  });
  add("renew_list_row_time_coin_without_enable", A, listInput({ category: 109 }), {
    steps: [jw(P.details, anDetails()), jw(P.delays, delays([BATCH_ROW("b-tc2", "2027-01-01 00:00:00", { enableAmount: undefined })]))],
  });
  add("renew_list_row_null", A, listInput(), { steps: [jw(P.details, anDetails()), jw(P.delays, delays([null]))] });
  // Thao tác gia hạn đang dở của chính người dùng, máy, loại, điểm bán này.
  const pendingOp = (number, overrides = {}) => ({
    ...renewInput({ operationId: op(number) }), userId: "user-1", deviceId: DEVICE, fingerprint: "fp", status: "PROCESSING",
    previousExpiry: "2026-12-31 23:59:59", amount: 50, createdAt: iso(NOW - MINUTE_MS), updatedAt: iso(NOW - MINUTE_MS),
    ...overrides,
  });
  add("renew_list_pending", A, listInput(), {
    set: { [renewalPath(AN, op(11))]: pendingOp(11) },
    steps: [jw(P.details, anDetails()), jw(P.delays, delays())],
  });
  add("renew_list_pending_unknown", A, listInput(), {
    set: { [renewalPath(AN, op(12))]: pendingOp(12, { status: "UNKNOWN", originalExpiryDate: "2026-12-31" }) },
    steps: [jw(P.details, anDetails()), jw(P.delays, delays())],
  });
  add("renew_list_pending_others", A, listInput(), {
    set: {
      [renewalPath(AN, op(13))]: pendingOp(13, { userId: "user-4" }),
      [renewalPath(AN, op(14))]: pendingOp(14, { deviceId: "device-9" }),
      [renewalPath(AN, op(15))]: pendingOp(15, { category: 104 }),
      [renewalPath(AN, op(16))]: pendingOp(16, { status: "SUCCEEDED" }),
      [renewalPath(AN, op(17))]: pendingOp(17, { warehouseId: OTHER_WAREHOUSE }),
      [renewalPath(AN, op(18))]: pendingOp(18, { status: "FAILED" }),
    },
    steps: [jw(P.details, anDetails()), jw(P.delays, delays())],
  });
  add("renew_list_pending_no_previous_expiry", A, listInput(), {
    set: { [renewalPath(AN, op(19))]: without(pendingOp(19), "previousExpiry") },
    steps: [jw(P.details, anDetails()), jw(P.delays, delays())],
  });
  add("renew_list_pending_category_not_enabled", A, listInput({ category: 102 }), {
    set: { [renewalPath(AN, op(20))]: pendingOp(20, { category: 102 }) },
    steps: [jw(P.details, anDetails())],
  });
}

function renewCalls(add) {
  const A = "renewMemberStoredValue";
  // Không có hạn gốc: đọc chi tiết, khoản theo loại, rồi gửi gia hạn.
  const reads = (rows = [BATCH_ROW()], category = 101) => [
    jw(P.details, anDetails()), jw(category === 109 ? P.timecoin : P.enabled, jwOk(rows)),
  ];
  add("renew_ok", A, renewInput(), { steps: [...reads(), jw(P.delay, jwOk(null))] });
  add("renew_time_coin", A, renewInput({ category: 109 }), { steps: [...reads([BATCH_ROW()], 109), jw(P.delay, jwOk(null))] });
  add("renew_with_original_expiry", A, renewInput({ originalExpiryDate: "2026-12-31" }), {
    steps: [jw(P.details, anDetails()), jw(P.delays, delays()), jw(P.delay, jwOk(null))],
  });
  add("renew_original_expiry_more_pages", A, renewInput({ originalExpiryDate: "2026-12-31", delayId: "b-60" }), {
    steps: [
      jw(P.details, anDetails()),
      jw(P.delays, delays(Array.from({ length: 50 }, (_v, i) => BATCH_ROW(`b-${i}`)), { totals: 61 })),
      jw(P.delays, delays([BATCH_ROW("b-60")], { totals: 61 })),
      jw(P.delay, jwOk(null)),
    ],
  });
  add("renew_original_expiry_not_found", A, renewInput({ originalExpiryDate: "2026-12-31" }), {
    steps: [jw(P.details, anDetails()), jw(P.delays, delays([BATCH_ROW("b-other")]))],
  });
  add("renew_original_expiry_no_totals_slice", A, renewInput({ originalExpiryDate: "2026-12-31", delayId: "b-55" }), {
    steps: [
      jw(P.details, anDetails()),
      jw(P.delays, delays(Array.from({ length: 60 }, (_v, i) => BATCH_ROW(`b-${i}`)))),
      jw(P.delays, delays(Array.from({ length: 60 }, (_v, i) => BATCH_ROW(`b-${i}`)))),
      jw(P.delay, jwOk(null)),
    ],
  });
  add("renew_batch_missing", A, renewInput({ delayId: "batch-x" }), { steps: reads() });
  add("renew_batch_other_shop", A, renewInput(), { steps: reads([BATCH_ROW("batch-1", undefined, { shopId: OTHER_SHOP })]) });
  add("renew_permanent", A, renewInput(), { steps: reads([BATCH_ROW("batch-1", "2099-01-01 00:00:00")]) });
  add("renew_amount_zero", A, renewInput(), { steps: reads([BATCH_ROW("batch-1", undefined, { amount: 0 })]) });
  add("renew_date_not_later", A, renewInput({ delayDate: "2026-12-31" }), { steps: reads() });
  add("renew_date_before_today", A, renewInput({ delayDate: "2026-12-13" }), {
    steps: reads([BATCH_ROW("batch-1", "2026-11-01 00:00:00")]),
  });
  add("renew_date_today", A, renewInput({ delayDate: "2026-12-14" }), {
    steps: [...reads([BATCH_ROW("batch-1", "2026-11-01 00:00:00")]), jw(P.delay, jwOk(null))],
  });
  add("renew_category_not_enabled", A, renewInput({ category: 102 }), { steps: [jw(P.details, anDetails())] });
  add("renew_refused", A, renewInput(), { steps: [...reads(), jw(P.delay, jwRefused("Khoản đã khóa"))] });
  add("renew_refused_blank", A, renewInput(), { steps: [...reads(), jw(P.delay, jwRefused(""))] });
  add("renew_network", A, renewInput(), { steps: [...reads(), jw(P.delay, NETWORK)] });
  add("renew_http_500", A, renewInput(), { steps: [...reads(), jw(P.delay, jwHttp(500))] });
  add("renew_not_json", A, renewInput(), { steps: [...reads(), jw(P.delay, NOT_JSON)] });
  add("renew_success_missing", A, renewInput(), { steps: [...reads(), jw(P.delay, jwRaw({ code: 0 }))] });
  add("renew_member_code_missing", A, renewInput(), {
    steps: [jw(P.details, anDetails({ memberCode: undefined })), jw(P.enabled, jwOk([BATCH_ROW()])), jw(P.delay, jwOk(null))],
  });
  add("renew_member_code_number", A, renewInput(), {
    steps: [jw(P.details, anDetails({ memberCode: 7 })), jw(P.enabled, jwOk([BATCH_ROW()])), jw(P.delay, jwOk(null))],
  });
  add("renew_remark_short", A, renewInput({ remark: " abcd " }));
  add("renew_remark_long", A, renewInput({ remark: "a".repeat(501) }));
  add("renew_remark_padded", A, renewInput({ remark: "  Gia hạn tay  " }), { steps: [...reads(), jw(P.delay, jwOk(null))] });
  add("renew_operation_bad", A, renewInput({ operationId: "op-1" }));
  add("renew_operation_upper", A, renewInput({ operationId: op(1).toUpperCase() }), { steps: [...reads(), jw(P.delay, jwOk(null))] });
  add("renew_delay_id_bad", A, renewInput({ delayId: "batch 1" }));
  add("renew_delay_date_bad", A, renewInput({ delayDate: "2027-02-29" }));
  add("renew_delay_date_far", A, renewInput({ delayDate: "2101-01-01" }));
  add("renew_original_bad", A, renewInput({ originalExpiryDate: "31/12/2026" }));
  add("renew_original_null", A, renewInput({ originalExpiryDate: null }));
  add("renew_viewer", A, renewInput(), { uid: "user-2" });
  add("renew_profile_missing", A, renewInput({ uid: BINH }));
  add("renew_disabled", A, renewInput(), { steps: [jw(P.details, anDetails({ isEnabled: false }))] });
  // Bản ghi và khóa có sẵn.
  const opPath = renewalPath(AN, op(1));
  const lock = renewalLockPath(AN, "batch-1");
  const fingerprint = JSON.stringify([SHOP, WAREHOUSE, 101, "batch-1", "2027-01-31", "Gia hạn cho khách", "user-1", DEVICE]);
  const previousOp = (overrides = {}) => ({
    ...renewInput(), userId: "user-1", deviceId: DEVICE, fingerprint, status: "PROCESSING",
    previousExpiry: "2026-12-31 23:59:59", amount: 50, createdAt: iso(NOW - 10 * MINUTE_MS), updatedAt: iso(NOW - 10 * MINUTE_MS),
    ...overrides,
  });
  add("renew_repeat_succeeded", A, renewInput(), {
    set: { [opPath]: previousOp({ status: "SUCCEEDED", completedAt: iso(NOW - MINUTE_MS) }) },
  });
  add("renew_repeat_other_fingerprint", A, renewInput({ remark: "Lý do khác hẳn" }), {
    set: { [opPath]: previousOp() },
  });
  add("renew_repeat_unknown_applied", A, renewInput(), {
    set: { [opPath]: previousOp({ status: "UNKNOWN" }), [lock]: { operationId: op(1), status: "PROCESSING", lastConfirmedExpiry: "2026-12-31" } },
    steps: [jw(P.details, anDetails()), jw(P.enabled, jwOk([BATCH_ROW()])), jw(P.delays, delays([BATCH_ROW("batch-1", "2027-01-31 23:59:59")]))],
  });
  add("renew_repeat_unknown_lock_other", A, renewInput(), {
    set: { [opPath]: previousOp({ status: "UNKNOWN" }), [lock]: { operationId: op(9), status: "PROCESSING" } },
    steps: [jw(P.details, anDetails()), jw(P.enabled, jwOk([BATCH_ROW()])), jw(P.delays, delays([BATCH_ROW("batch-1", "2027-01-31 23:59:59")]))],
  });
  add("renew_repeat_unknown_not_applied", A, renewInput(), {
    set: { [opPath]: previousOp({ status: "UNKNOWN" }), [lock]: { operationId: op(1), status: "PROCESSING", lastConfirmedExpiry: "2026-12-31" } },
    steps: [jw(P.details, anDetails()), jw(P.enabled, jwOk([BATCH_ROW()])), jw(P.delays, delays([]))],
  });
  add("renew_repeat_processing_old_date", A, renewInput(), {
    set: { [opPath]: previousOp(), [lock]: { operationId: op(1), status: "PROCESSING", lastConfirmedExpiry: "2026-12-31" } },
    steps: [jw(P.details, anDetails()), jw(P.enabled, jwOk([BATCH_ROW()])), jw(P.delays, delays([BATCH_ROW("batch-1", "2027-01-31 08:00:00", { shopId: OTHER_SHOP })]))],
  });
  add("renew_repeat_failed", A, renewInput(), {
    set: { [opPath]: previousOp({ status: "FAILED" }), [lock]: { operationId: op(1), status: "SUCCEEDED", delayDate: "2026-12-31" } },
    steps: [...reads(), jw(P.delay, jwOk(null))],
  });
  add("renew_repeat_failed_lock_date_moved", A, renewInput(), {
    set: { [opPath]: previousOp({ status: "FAILED" }), [lock]: { operationId: op(1), status: "SUCCEEDED", delayDate: "2026-12-30" } },
    steps: reads(),
  });
  add("renew_repeat_failed_lock_later", A, renewInput({ delayDate: "2027-01-15" }), {
    set: { [lock]: { operationId: op(7), status: "SUCCEEDED", delayDate: "2027-02-01" } },
    steps: reads([BATCH_ROW("batch-1", "2027-02-01 00:00:00")]),
  });
  add("renew_lock_processing_other", A, renewInput(), {
    set: { [lock]: { operationId: op(7), status: "PROCESSING", lastConfirmedExpiry: "2026-12-31" } },
    steps: reads(),
  });
  add("renew_lock_succeeded_same_date", A, renewInput(), {
    set: { [lock]: { operationId: op(7), status: "SUCCEEDED", delayDate: "2026-12-31" } },
    steps: [...reads(), jw(P.delay, jwOk(null))],
  });
  add("renew_lock_succeeded_no_date", A, renewInput(), {
    set: { [lock]: { operationId: op(7), status: "SUCCEEDED" } },
    steps: [...reads(), jw(P.delay, jwOk(null))],
  });
  add("renew_op_created_during", A, renewInput(), {
    steps: [...reads().slice(0, 1), jw(P.enabled, jwOk([BATCH_ROW()]), { [opPath]: previousOp({ fingerprint: "khac" }) })],
  });
  add("renew_op_succeeded_during", A, renewInput(), {
    steps: [...reads().slice(0, 1), jw(P.enabled, jwOk([BATCH_ROW()]), {
      [opPath]: previousOp({ status: "SUCCEEDED", completedAt: iso(NOW - MINUTE_MS) }),
    })],
  });
  add("renew_lock_taken_during_send", A, renewInput(), {
    steps: [...reads(), jw(P.delay, jwOk(null), { [lock]: { operationId: op(8), status: "PROCESSING" } })],
  });
  add("renew_lock_taken_during_refusal", A, renewInput(), {
    steps: [...reads(), jw(P.delay, jwRefused("Từ chối"), { [lock]: { operationId: op(8), status: "PROCESSING" } })],
  });
  add("renew_previous_created_at_kept", A, renewInput(), {
    set: { [opPath]: previousOp({ status: "FAILED", createdAt: "2026-12-01T00:00:00.000Z" }) },
    steps: [...reads(), jw(P.delay, jwOk(null))],
  });
}

// ---------- Trạng thái bật, tắt khi tra thành viên (phần 4.1, `withLiveMemberStatus`) ----------

/** 鲸舰 trả hồ sơ theo uid (`member_getmember_uid`), dạng như bộ sinh 4.1. */
const byUid = (overrides = {}) => hkOk({
  uid: AN, memberCode: "CARD-AN-1", nickName: "An", email: "an@example.invalid", birthday: "1990-01-02",
  phone: AN_PHONE, realName: "Nguyễn Văn An", sex: "male", levelName: "Bạc",
  storedValue: [{ category: 1, value: 50000 }, { category: 6, value: 12 }], ...overrides,
});
const lookupInput = (overrides = {}) => scope({ mode: "PHONE", query: AN_PHONE, ...overrides });
const NEW_MEMBER = "uid-moi";
const NEW_MEMBER_PHONE = "0900000031";
/** 鲸舰 trả theo số điện thoại (`member_getmember_phone`): một tài khoản ở cửa hàng này. */
const byPhone = () => hkOk({
  mid: "MID-MOI", phone: NEW_MEMBER_PHONE, realName: "Đặng Mới", sex: "female", birthday: "1995-05-06 00:00:00",
  email: null, items: [{ shopId: SHOP, shopName: "Cửa hàng số 1", uid: NEW_MEMBER, levelName: "Thường", storedValues: [] }],
});

function lookupStatusCalls(add) {
  const A = "lookupMember";
  // An đã có hồ sơ ở cửa hàng: hỏi 鲸舰 theo uid, rồi hỏi JoyWorld trạng thái, rồi ghi hồ sơ.
  const status = (name, reply, options = {}) => add(name, A, lookupInput(), {
    ...options, steps: [hk("member_getmember_uid", byUid()), ...(Array.isArray(reply) ? reply : [jw(P.details, reply)])],
  });
  status("lookup_status_enabled", details());
  status("lookup_status_disabled", details({ isEnabled: false }));
  status("lookup_status_text", details({ isEnabled: "true" }));
  status("lookup_status_missing", details({ isEnabled: undefined }));
  status("lookup_status_other_shop", details({ shopId: OTHER_SHOP }));
  status("lookup_status_shop_text", details({ shopId: " 101 " }));
  status("lookup_status_shop_word", details({ shopId: "abc" }));
  status("lookup_status_shop_null", details({ shopId: null }));
  status("lookup_status_shop_missing", details({ shopId: undefined, isEnabled: false }));
  status("lookup_status_data_null", jwOk(null));
  status("lookup_status_data_array", jwOk([]));
  status("lookup_status_data_text", jwOk("x"));
  status("lookup_status_refused", jwRefused("Không tìm thấy thông tin thành viên"));
  status("lookup_status_http_500", jwHttp(500));
  status("lookup_status_network", NETWORK);
  status("lookup_status_not_json", NOT_JSON);
  status("lookup_status_401_relogin", [
    jw(P.details, jwHttp(401)),
    jw(P.workplaces, jwOk([{ workPlaceId: "wp-1" }])),
    jw(P.cashierLogin, jwOk({ token: "jw-cashier-new", shopId: SHOP, expiresIn: 30 })),
    jw(P.details, details({ isEnabled: false })),
  ]);
  status("lookup_status_cold", [
    jw(P.managerLogin, jwOk({ token: "jw-manager-new" })),
    jw(P.workplaces, jwOk([{ workPlaceId: "wp-1" }])),
    jw(P.cashierLogin, jwOk({ token: "jw-cashier-new", shopId: SHOP, expiresIn: 30 })),
    jw(P.details, details()),
  ], { jwCache: "cold" });
  status("lookup_status_cold_login_fails", [jw(P.managerLogin, jwHttp(500))], { jwCache: "cold" });
  add("lookup_status_selected", A, lookupInput({ selectedUid: AN }), {
    steps: [hk("member_getmember_uid", byUid()), jw(P.details, details({ isEnabled: false }))],
  });
  // Số chưa có hồ sơ: 3 lượt 鲸舰 (số điện thoại, số điện thoại, uid), rồi JoyWorld, rồi tạo hồ sơ.
  add("lookup_status_new_member", A, lookupInput({ query: NEW_MEMBER_PHONE }), {
    steps: [
      hk("member_getmember_phone", byPhone()), hk("member_getmember_phone", byPhone()),
      hk("member_getmember_uid", byUid({ uid: NEW_MEMBER, phone: NEW_MEMBER_PHONE, realName: "Đặng Mới", memberCode: "" })),
      jw(P.details, details({ memberAcctId: NEW_MEMBER, isEnabled: false })),
    ],
  });
  // 鲸舰 từ chối thì không hỏi JoyWorld.
  add("lookup_status_hk_refused", A, lookupInput(), { steps: [hk("member_getmember_uid", hkRefused(1001, "Không có"))] });
}

function baseCalls() {
  const cases = [];
  const add = (...args) => cases.push(call(...args));
  frameCalls(add);
  lookupStatusCalls(add);
  issueInfoCalls(add);
  issueCheckCalls(add);
  issueConfirmCalls(add);
  purchaseCalls(add);
  previewReturnCalls(add);
  createReturnCalls(add);
  recoveryCalls(add);
  renewalListCalls(add);
  renewCalls(add);
  return cases;
}

/** Trạng thái thật do các lần gọi để lại: một lô gỡ thẻ. */
async function buildStates(run) {
  BASES.jobs = await run(call("setup_return_job", "createMemberCardReturnJob", createInput()));
}

function derivedCalls() {
  const cases = [];
  const add = (...args) => cases.push(call(...args));
  existingReturnCalls(add);
  return cases;
}

// ---------- Bảng luật thuần ----------

function ruleCases() {
  const cases = {};
  // structuredClone giữ -0, NaN, undefined như trong `input` đã ghi (JSON.stringify thì làm mất).
  const group = (name, inputs, work) => {
    cases[name] = inputs.map((input) => ({ input: toFixture(input), output: pure(() => work(structuredClone(input))) }));
  };
  const infoInputs = [
    issueInfo(), issueInfo({ shopId: "101" }), issueInfo({ shopId: -1 }), issueInfo({ shopId: 2 ** 53 }), issueInfo({ shopId: 1e21 }),
    issueInfo({ shopId: 1.0 }), issueInfo({ warehouseId: "" }), issueInfo({ warehouseId: "w".repeat(128) }),
    issueInfo({ warehouseId: "w".repeat(129) }), issueInfo({ warehouseId: 5 }), issueInfo({ uid: "  uid-an  " }),
    issueInfo({ uid: "" }), issueInfo({ uid: "u".repeat(128) }), issueInfo({ lookupQuery: " " }),
    issueInfo({ lookupQuery: " " }), issueInfo({ lookupQuery: "﻿x" }), issueInfo({ lookupQuery: "😀".repeat(64) }),
    issueInfo({ lookupQuery: "😀".repeat(65) }), issueInfo({ lookupQuery: " x " }), issueInfo({ lookupQuery: "x".repeat(128) }),
    issueInfo({ lookupQuery: "x".repeat(129) }), null, [], "x", 5, {},
  ];
  group("issueInfoInput", infoInputs, memberPolicy.validateMemberCardIssueInfoInput);
  group("issueCheckInput", [
    issueCheck(), issueCheck({ memberCode: "a_b-C9" }), issueCheck({ memberCode: "Ä" }), issueCheck({ memberCode: null }),
    issueCheck({ memberCode: "" }), issueCheck({ memberCode: "  " }), issueCheck({ memberCode: "c".repeat(64) }),
    issueCheck({ memberCode: " c\t" }), issueCheck({ memberCode: "١٢٣" }), issueCheck({ shopId: undefined }),
    issueCheck({ warehouseId: null }), null, [1], "x",
  ], memberPolicy.validateMemberCardIssueCheckInput);
  group("issueConfirmInput", [
    issueConfirm(), issueConfirm({ dynamicSerialNo: null }), issueConfirm({ dynamicSerialNo: " " }),
    issueConfirm({ dynamicSerialNo: "s".repeat(256) }), issueConfirm({ memberIcCard: " chip " }),
    issueConfirm({ memberIcCard: "" }), issueConfirm({ memberAcctId: 5 }), issueConfirm({ memberCode: null }),
    issueConfirm({ memberCode: "x y" }), issueConfirm({ lookupQuery: undefined }), issueConfirm({ uid: AN, memberAcctId: " uid-an " }),
    issueConfirm({ memberAcctId: "u".repeat(128) }), issueConfirm({ memberAcctId: "u".repeat(129) }),
    issueConfirm({ memberIcCard: "a".repeat(128) }), issueConfirm({ memberIcCard: "a".repeat(129) }),
  ], memberPolicy.validateMemberCardIssueConfirmInput);
  const searchBase = { shopId: SHOP, warehouseId: WAREHOUSE, uid: AN, category: 101 };
  group("renewalSearch", [
    searchBase, { ...searchBase, category: 109 }, { ...searchBase, category: 103 }, { ...searchBase, category: 101.0 },
    { ...searchBase, category: "101" }, { ...searchBase, category: null }, { ...searchBase, startDate: "2026-01-01" },
    { ...searchBase, startDate: "2026-1-1" }, { ...searchBase, startDate: "2026-13-01" }, { ...searchBase, startDate: "2026-02-29" },
    { ...searchBase, startDate: "2024-02-29" }, { ...searchBase, startDate: "1999-12-31" }, { ...searchBase, endDate: "2100-12-31" },
    { ...searchBase, endDate: "2101-01-01" }, { ...searchBase, startDate: "2027-01-01", endDate: "2027-01-01" },
    { ...searchBase, startDate: "2027-01-02", endDate: "2027-01-01" }, { ...searchBase, startDate: 20260101 },
    { ...searchBase, startDate: null, endDate: "" }, { ...searchBase, page: 1 }, { ...searchBase, page: 10000 },
    { ...searchBase, page: 1.5 }, { ...searchBase, page: null }, { ...searchBase, page: -1 }, { ...searchBase, uid: "" },
    { ...searchBase, shopId: 0 }, { ...searchBase, startDate: "２０２６-01-01" }, { ...searchBase, startDate: "2026-01-01 " },
    { ...searchBase, startDate: "2000-02-29" }, { ...searchBase, startDate: "2100-02-29", endDate: "2100-12-31" },
    null, [],
  ], renewalPolicy.validateRenewalSearch);
  const renewBase = { ...searchBase, operationId: op(1), delayId: "batch-1", delayDate: "2027-01-31", remark: "Gia hạn cho khách" };
  group("renewalInput", [
    renewBase, { ...renewBase, operationId: op(1).toUpperCase() }, { ...renewBase, operationId: "00000000000040008000000000000001" },
    { ...renewBase, operationId: `${op(1)}\n` }, { ...renewBase, operationId: 5 }, { ...renewBase, delayId: "a".repeat(128) },
    { ...renewBase, delayId: "a".repeat(129) }, { ...renewBase, delayId: "é" }, { ...renewBase, delayId: "a_b-1" },
    { ...renewBase, delayId: "" }, { ...renewBase, delayDate: "2027-02-29" }, { ...renewBase, delayDate: "2028-02-29" },
    { ...renewBase, delayDate: "1999-01-01" }, { ...renewBase, delayDate: "2100-12-31" }, { ...renewBase, delayDate: "2027-1-31" },
    { ...renewBase, delayDate: "2027-01-31T00:00:00Z" }, { ...renewBase, remark: "abcd" }, { ...renewBase, remark: "  abcde  " },
    { ...renewBase, remark: "😀😀😀" }, { ...renewBase, remark: "a".repeat(500) }, { ...renewBase, remark: "a".repeat(501) },
    { ...renewBase, remark: 12345 }, { ...renewBase, remark: undefined }, { ...renewBase, originalExpiryDate: "2026-12-31" },
    { ...renewBase, originalExpiryDate: "" }, { ...renewBase, originalExpiryDate: null }, { ...renewBase, originalExpiryDate: "x" },
    { ...renewBase, category: 120 }, { ...renewBase, operationId: "abcdef01-abcd-4abc-8abc-abcdef012345" },
    { ...renewBase, operationId: "ABCDEF01-ABCD-4ABC-8ABC-ABCDEF012345" }, { ...renewBase, delayDate: "2100-02-29" },
    { ...renewBase, delayDate: "2000-02-29" }, null,
  ], renewalPolicy.validateRenewalInput);
  group("calendarDate", [
    NOW, RealDate.UTC(2026, 11, 13, 16, 59, 59, 999), RealDate.UTC(2026, 11, 13, 17, 0, 0, 0), 0, -1, 8.64e15 - 7 * 3600000,
    RealDate.UTC(2024, 1, 28, 17, 0, 0), RealDate.UTC(1999, 11, 31, 17, 0, 0),
  ], (ms) => renewalPolicy.hkCalendarDate(new RealDate(ms)));
  const rows = [
    [BATCH_ROW()], [BATCH_ROW("b", "2026-12-14 10:00:00")], [BATCH_ROW("b", "2026-12-14 09:59:59.999")],
    [BATCH_ROW("b", "2026-12-14T03:00:00.000Z")], [BATCH_ROW("b", "2026-12-14 10:00:00 +07:00")],
    [BATCH_ROW("b", "2026-12-14 10:00:00+07")], [BATCH_ROW("b", "2026-12-14 10:00")], [BATCH_ROW("b", "2026-12-14")],
    [BATCH_ROW("b", "2026-12-14T10:00:00")], [BATCH_ROW("b", "Dec 14 2026 10:00:00")], [BATCH_ROW("b", "2026/12/14 10:00:00")],
    [BATCH_ROW("b", "")], [BATCH_ROW("b", "  2027-01-01 00:00:00  ")], [BATCH_ROW("b", "2076-12-14 00:00:00")],
    [BATCH_ROW("b", "2077-01-01 00:00:00")], [BATCH_ROW("b", "+275760-09-13 00:00:00")], [BATCH_ROW("b", "0000-01-01 00:00:00")],
    [BATCH_ROW("b", "2027-01-01 00:00:00", { amount: "0x10" })], [BATCH_ROW("b", "2027-01-01 00:00:00", { amount: "" })],
    [BATCH_ROW("b", "2027-01-01 00:00:00", { amount: null })], [BATCH_ROW("b", "2027-01-01 00:00:00", { amount: [3] })],
    [BATCH_ROW("b", "2027-01-01 00:00:00", { amount: true })], [BATCH_ROW("b", "2027-01-01 00:00:00", { amount: -0 })],
    [BATCH_ROW("b", "2027-01-01 00:00:00", { shopId: null })], [BATCH_ROW("b", "2027-01-01 00:00:00", { shopId: "1e2" })],
    [BATCH_ROW("b", "2027-01-01 00:00:00", { shopId: " 101 " })], [BATCH_ROW("b".repeat(129))], [BATCH_ROW("b_é")],
    [BATCH_ROW("b", "2027-01-01 00:00:00", { enableAmount: 0 })], [BATCH_ROW("b", "2027-01-01 00:00:00", { enableAmount: null })],
    [BATCH_ROW("b", "2027-01-01 00:00:00", { enableAmount: "" })], [BATCH_ROW("b", "2027-01-01 00:00:00", { enableAmount: undefined })],
    [BATCH_ROW("b", "2027-01-01 00:00:00", { amount: -1, enableAmount: 0 })], [BATCH_ROW("b", "2026-01-01 00:00:00", { limitAmount: "-0.5" })],
    [BATCH_ROW("b", "2027-01-01 00:00:00", { shopId: "abc" })], [BATCH_ROW("b", "2027-01-01 00:00:00", { shopId: 1.5 })],
    [], [BATCH_ROW("a"), BATCH_ROW("b", "x")], [5], [[1]],
  ];
  const mapping = [];
  for (const data of rows) for (const category of [101, 109]) mapping.push({ data, category });
  mapping.push({ data: { rows: [] }, category: 101 }, { data: null, category: 101 });
  group("renewalBatches", mapping, ({ data, category }) => renewalService.mapRenewalBatches(data, category, new RealDate(NOW)));
  group("recoveryId", [[SHOP, PCODE], [0, ""], [-5, "Ä"], [1.5, "x"], [SHOP, "😀"]], ([shop, code]) => recoveryPolicy.recoveryId(shop, code));
  group("recoveryInput", [
    recoveryInputOf(), recoveryInputOf({ cardUuid: "abcdef01" }), recoveryInputOf({ cardUuid: "abcdef0" }),
    recoveryInputOf({ cardUuid: "a".repeat(128) }), recoveryInputOf({ cardUuid: "a".repeat(129) }),
    recoveryInputOf({ memberCode: "" }), recoveryInputOf({ memberCode: "c".repeat(64) }), recoveryInputOf({ memberCode: "c".repeat(65) }),
    recoveryInputOf({ memberCode: 12345 }), recoveryInputOf({ memberCode: null }), recoveryInputOf({ shopId: "101" }),
    recoveryInputOf({ shopId: 1.5 }), recoveryInputOf({ shopId: -3 }), recoveryInputOf({ warehouseId: "" }),
    recoveryInputOf({ warehouseId: 7 }), recoveryInputOf({ warehouseId: ["a"] }), recoveryInputOf({ warehouseId: "w".repeat(129) }),
    recoveryInputOf({ previewToken: "t" }), recoveryInputOf({ previewToken: 5 }), recoveryInputOf({ extra: 1 }),
    recoveryInputOf({ memberCode: "PCARD\n" }), null, "x", [],
  ], recoveryPolicy.recoveryInput);
  const rec = recovery(PCODE, PCHIP);
  const owner = (overrides = {}) => ({
    memberAcctId: GIANG, memberId: "MID-GIANG", shopId: SHOP, memberLevelType: 1, isEnabled: true,
    memberCardOutputs: [{ memberCode: PCODE, icCard: PCHIP }], ...overrides,
  });
  group("recoveryOwner", [
    owner(), owner({ memberCardOutputs: [] }), owner({ isEnabled: false }), owner({ isEnabled: 1 }), owner({ shopId: "101" }),
    owner({ memberLevelType: "1" }), owner({ memberLevelType: 2 }), owner({ memberId: null }), owner({ memberAcctId: undefined }),
    owner({ memberCardOutputs: [{ memberCode: PCODE, icCard: PCHIP.toLowerCase() }] }),
    owner({ memberCardOutputs: [{ memberCode: PCODE, icCard: 5 }] }), owner({ memberCardOutputs: [null] }),
    owner({ memberCardOutputs: "x" }), owner({ memberCardOutputs: [{ memberCode: PCODE, icCard: PCHIP }, { memberCode: "X", icCard: PCHIP }] }),
    owner({ memberCardOutputs: [{ memberCode: PCODE, icCard: "ß" }] }),
    owner({ memberCardOutputs: [{ memberCode: PCODE, icCard: PCHIP }, { memberCode: PCODE, icCard: PCHIP.toLowerCase() }] }),
  ], (details) => recoveryPolicy.assertRecoveryOwner(rec, details));
  group("physicalCard", [
    [{ memberCardOutputs: [{ memberCode: "A", icCard: "B" }] }, "A", "B"],
    [{ memberCardOutputs: [{ memberCode: "A", icCard: "b" }] }, "A", "B"],
    [{ memberCardOutputs: [{ memberCode: " A ", icCard: " B " }] }, "A", "B"],
    [{ memberCardOutputs: [{ memberCode: 1, icCard: 2 }] }, "1", "2"],
    [{ memberCardOutputs: [{ memberCode: 1.5, icCard: 2e21 }] }, "1.5", "2e+21"],
    [{ memberCardOutputs: [{ memberCode: NaN, icCard: 2 }] }, "NaN", "2"],
    [{ memberCardOutputs: [null, "x", { memberCode: "A", icCard: "B" }] }, "A", "B"],
    [{ memberCardOutputs: {} }, "A", "B"], [null, "A", "B"], [[], "A", "B"], [{ memberCardOutputs: [] }, "A", "B"],
  ], ([value, code, chip]) => cardIssue.memberDetailsContainPhysicalCard(value, code, chip));
  group("base64url", [
    "eyJhIjoxfQ", "eyJhIjoxfQ==", "eyJhIjoxfQ=", "eyJh Ijox fQ", "eyJh*Ijox!fQ", "eyJhIjoxfQ.x", "e", "ey", "eyJ", "",
    "+/+/", "-_-_", "4pyT", "8J-YgA", "_w", "__8", "wyg", "w6", "eyJhIjoxfQ\n", "eyJhIjoxfQ=x",
  ], (text) => Buffer.from(text, "base64url").toString());
  group("joyworldBaseUrl", [
    [JW.baseUrl, undefined], [" http://jw.invalid/// ", "http://hk.invalid/openapi/action"], ["", "http://hk.invalid:81/openapi/action"],
    [undefined, undefined], ["  ", ""], [undefined, "https://hk.invalid"],
  ], ([joyworld, hkUrl]) => catalog.resolveJoyworldBaseUrl(joyworld, hkUrl));
  return cases;
}

// ---------- Chạy ----------

function jposCommit() {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function warm(mode) {
  catalog.resetJoyworldAccessTokenCachesForTest();
  if (mode === "cold") return;
  record.warming = true;
  try {
    await catalog.getJoyworldManagerAccessToken();
    if (mode === "warm") await catalog.getJoyworldCashierAccessToken(SHOP);
  } finally {
    record.warming = false;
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
  process.env.HK_API_BASE_URL = scenario.hkMock ? "" : HK.baseUrl;
  if (scenario.shopId === null) delete process.env.HK_API_SHOP_ID;
  else process.env.HK_API_SHOP_ID = String(scenario.shopId);
  if (scenario.noKey) delete process.env.HK_API_KEY;
  else process.env.HK_API_KEY = HK.key;
  timers.setTime(RealDate.parse(scenario.now));
  await warm(scenario.jwCache);
  Object.assign(record, { seed: scenario.name, steps: [...scenario.steps], calls: [], random: {}, problems: [], last: before });
  record.active = true;
  let expected;
  try {
    expected = await invoke(clone(scenario.data), scenario.uid);
  } finally {
    record.active = false;
  }
  if (record.steps.length > 0) record.problems.push(`còn ${record.steps.length} phản hồi chưa dùng`);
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
    jw_cache: scenario.jwCache,
    hk_mock: scenario.hkMock,
    hk_key: !scenario.noKey,
    expected,
    writes: changes(before, after),
    calls: record.calls,
    random: record.random,
  };
  return { entry, after, problems };
}

test("sinh bộ tình huống cấp thẻ, gỡ thẻ, khôi phục thẻ, gia hạn qua backend JJL", async (t) => {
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
  catalog.resetJoyworldAccessTokenCachesForTest();
  if (process.env.POS_MEMBER_CARD_SCENARIOS_DEBUG) {
    fs.writeFileSync(process.env.POS_MEMBER_CARD_SCENARIOS_DEBUG, `${calls.map((entry) => JSON.stringify({
      name: entry.name, expected: entry.expected.error ?? entry.expected.result, writes: Object.keys(entry.writes),
      calls: entry.calls.map((item) => `${item.to}:${item.reply.target}:${item.reply.kind}`), random: entry.random,
    })).join("\n")}\n`, "utf8");
  }
  assert.deepEqual(problems, [], "phản hồi soạn sẵn không khớp các lần JPOS gọi");
  const rules = ruleCases();

  // Soát nhanh: tình huống chính phải ra đúng như đọc từ code.
  const byName = Object.fromEntries(calls.map((entry) => [entry.name, entry]));
  const resultOf = (name) => {
    assert.ok(byName[name].expected.result, `${name}: ${JSON.stringify(byName[name].expected)}`);
    return byName[name].expected.result;
  };
  const errorOf = (name) => {
    assert.ok(byName[name].expected.error, `${name}: phải là lỗi`);
    return byName[name].expected.error;
  };
  const written = (name) => Object.keys(byName[name].writes).sort();
  assert.equal(resultOf("lookup_status_enabled").member.isEnabled, true);
  assert.equal(resultOf("lookup_status_disabled").member.isEnabled, false);
  assert.equal(resultOf("lookup_status_refused").member.isEnabled, null);
  assert.equal(resultOf("lookup_status_new_member").member.isEnabled, false);
  assert.equal(resultOf("lookup_status_selected").member.isEnabled, false);
  assert.equal(errorOf("lookup_status_other_shop").status, "PERMISSION_DENIED");
  assert.deepEqual(resultOf("info_ok"), { memberAcctId: AN, maxReceiveCard: 3, takeCardNum: 1, surplusQty: 1 });
  assert.equal(byName.info_ok.calls[0].headers.Authorization, `Bearer ${WARM.cashier}`);
  assert.equal(byName.info_ok.calls[0].timeout, 30_000);
  assert.equal(errorOf("info_lookup_network").status, "UNAVAILABLE");
  assert.deepEqual(errorOf("info_disabled").details, { action: "MEMBER_DISABLED" });
  assert.equal(resultOf("check_ok").dynamicSerialNo, SERIAL);
  assert.deepEqual(resultOf("confirm_ok"), { message: "Cấp thẻ thành công" });
  assert.deepEqual(written("confirm_ok"), [memberPath(AN)]);
  assert.equal(byName.confirm_ok.writes[memberPath(AN)].memberCode, NEW_CODE);
  assert.deepEqual(written("confirm_serial_changed"), [lockPath(SHOP, NEW_CODE), memberLockPath(AN)].sort());
  assert.equal(errorOf("confirm_card_locked").status, "ABORTED");
  assert.equal(resultOf("buy_attached").message, "Joyworld đã gắn thẻ qua đơn bán thẻ và POS đã đồng bộ.");
  assert.equal(errorOf("buy_never_settles").status, "FAILED_PRECONDITION");
  assert.ok(byName.buy_buycard_refused.calls.some((item) => item.url.endsWith(P.cancel)));
  assert.equal(resultOf("return_preview_ready").state, "READY");
  assert.equal(resultOf("return_preview_free").state, "ALREADY_FREE");
  assert.deepEqual(resultOf("return_create_one"), { jobId: JOB });
  assert.deepEqual(written("return_create_one"), [jobPath(JOB)]);
  assert.equal(byName.return_create_one.random.returnOperation.length, 1);
  assert.equal(errorOf("return_create_token_expired").status, "FAILED_PRECONDITION");
  assert.equal(resultOf("detect_ready_attached").recovery.canConfirm, true);
  assert.equal(resultOf("detect_no_permission").recovery.canConfirm, false);
  assert.equal(resultOf("recovery_confirm_ok").recovery.state, "QUEUED");
  assert.deepEqual(written("recovery_confirm_ok"), [
    lockPath(SHOP, PCODE), memberLockPath(GIANG), recoveryPath(SHOP, PCODE),
  ].sort());
  assert.equal(resultOf("renew_list_ok").batches.length, 1);
  assert.equal(resultOf("renew_ok").idempotentReplay, false);
  assert.deepEqual(written("renew_ok"), [renewalPath(AN, op(1)), renewalLockPath(AN, "batch-1")].sort());
  assert.equal(byName.renew_ok.calls.at(-1).headers["JJ-BizCode"], op(1));
  assert.equal(byName.renew_ok.calls[0].headers.Authorization, `Bearer ${WARM.manager}`);
  assert.equal(byName.renew_network.writes[renewalPath(AN, op(1))].status, "UNKNOWN");
  // Chỉ các collection của phần này bị ghi; tài liệu chỉ mất khi là khóa cấp thẻ hay do "bên khác" xóa.
  const WRITABLE = /^(pos_members|pos_member_card_locks|pos_member_card_return_jobs|pos_partner_card_recoveries)\/[^/]+$|^pos_members\/[^/]+\/(stored_value_renewals|stored_value_renewal_locks)\/[^/]+$/;
  for (const entry of calls) {
    assert.ok(Object.keys(entry.writes).every((item) => WRITABLE.test(item)), entry.name);
    const deleted = new Set(entry.calls.flatMap((step) => Object.entries(step.reply.during ?? {})
      .filter(([, fields]) => fields === null).map(([documentPath]) => documentPath)));
    assert.ok(
      Object.entries(entry.writes).every(([documentPath, item]) =>
        item !== null || deleted.has(documentPath) || documentPath.startsWith("pos_member_card_locks/")),
      `${entry.name}: không xóa tài liệu`,
    );
  }

  const output = {
    source: {
      jpos_commit: jposCommit(),
      generator: "functions/test/posMemberCardScenarios.emulator.js",
      generated_at: iso(NOW),
      tz: process.env.TZ,
    },
    hk: { base_url: HK.baseUrl, app_id: HK.appId, key: HK.key },
    joyworld: { base_url: JW.baseUrl, user: JW.user, password: JW.pass, warm: WARM },
    bases: BASES,
    rules,
    calls,
  };
  if (process.env.POS_MEMBER_CARD_SCENARIOS_OUT) {
    fs.writeFileSync(process.env.POS_MEMBER_CARD_SCENARIOS_OUT, `${JSON.stringify(output, null, 1)}\n`, "utf8");
  }
});
