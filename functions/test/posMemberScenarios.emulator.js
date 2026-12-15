/* eslint-disable @typescript-eslint/no-require-imports */
// JJL bước C, đợt 4, phần 4.1: sinh bộ tình huống tra cứu thành viên và hồ sơ qua backend để backend JJL phát lại
// (jjl-data-sync, api/tests/fixtures/pos_member_scenarios.json). 8 thao tác của getPosAuthSession: searchMemberPhones,
// lookupMember, getMemberCards, getMemberPassTickets, getMemberStoredValueHistory, fetchMemberProfileHistory,
// updateMemberProfileLocal, updateMemberProfileSyncRetry.
//
// Chạy chính code JPOS đã build (lib/) trên Firestore emulator, không bao giờ trên project thật:
// - 鲸舰 (HK): địa chỉ `.invalid`, mã ứng dụng và khóa giả; `fetch` là bản giả trả lần lượt các phản hồi soạn sẵn của tình
//   huống (kết quả, lỗi nghiệp vụ, lỗi HTTP, mất kết nối, hết giờ). Không có gì ra mạng. Vài tình huống chạy ở chế độ giả
//   có sẵn của JPOS (HK_API_BASE_URL rỗng), khi đó JPOS không gọi `fetch`.
// - JoyWorld (trạng thái bật, tắt của thành viên): không đặt tài khoản, như trên project test, nên JPOS báo thiếu cấu
//   hình, không gọi gì, và trả `isEnabled: null`. Backend JJL cũng không gọi JoyWorld ở phần này.
// - Giờ đóng băng trong một lần gọi. 8 thao tác này không dùng số ngẫu nhiên.
//
// Mỗi tình huống: Firestore trước (một nền cộng phần sửa), giờ, đầu vào, các phản hồi của 鲸舰. Ghi lại: kết quả hay lỗi
// như khung callable trả; tài liệu bị ghi; từng yêu cầu gửi 鲸舰 (URL, header, thân kể cả chữ ký, thời gian chờ) và phản
// hồi. Các nền `looked_up`, `edited_once`, `edited_twice` là trạng thái thật do các lần gọi `setup_*` để lại. Kèm các bảng
// luật thuần.
//
//   npm run build && TZ=UTC FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 GCLOUD_PROJECT=demo-jjl-pos-members \
//     POS_MEMBER_SCENARIOS_OUT=<file> node --test test/posMemberScenarios.emulator.js
//
// POS_MEMBER_SCENARIOS_DEBUG=<file> (không bắt buộc) ghi thêm bản tóm tắt mỗi tình huống, để soát nhanh khi sửa bộ sinh.
//
// Dữ liệu đều là dữ liệu giả: số điện thoại 09000000xx, email đuôi example.invalid.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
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
  "JOYWORLD_USER", "JOYWORLD_PASS", "JOYWORLD_BASE_URL", "SHADOW_BACKEND_URL",
];
for (const name of OWN_VARIABLES) {
  if (process.env[name] !== undefined) {
    throw new Error(`Bỏ biến ${name}: bộ sinh tự đặt khóa giả, không gọi 鲸舰, JoyWorld hay backend thật.`);
  }
}

// 鲸舰 giả: địa chỉ không bao giờ phân giải được, mã ứng dụng và khóa giả.
const HK = { baseUrl: "http://hk.jjl.invalid:8099", appId: "jjl-hk-app-id-gia", key: "jjl-hk-key-gia" };
process.env.HK_API_APP_ID = HK.appId;
process.env.HK_API_KEY = HK.key;

const RealDate = Date;
const { Timestamp } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
// Hàm encode của khung callable (đổi undefined thành null). firebase-functions không xuất nó trong "exports", nên nạp
// theo đường dẫn file.
const { encode } = require(path.resolve(__dirname, "../node_modules/firebase-functions/lib/common/providers/https.js"));
const { db } = require("../lib/config/firebase");
const { getPosAuthSession } = require("../lib/auth/functions");
const memberPolicy = require("../lib/member/memberPolicy");
const profileEditPolicy = require("../lib/member/profileEditPolicy");
const memberMapper = require("../lib/services/memberMapper");
const memberRepository = require("../lib/services/memberRepository");
const hkApi = require("../lib/services/hkApiService");
const hkSignature = require("../lib/utils/hk-signature");

const EMULATOR_DOCUMENTS =
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

// 10:00 ngày 14/12/2026 giờ Việt Nam.
const NOW = RealDate.UTC(2026, 11, 14, 3, 0, 0, 0);
const iso = (ms) => new RealDate(ms).toISOString();
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const clone = (value) => JSON.parse(JSON.stringify(value));

/** Bỏ các khóa trong `keys` khỏi bản sao của `value` (trường thiếu hẳn, khác với null). */
function without(value, ...keys) {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

// ---------- Ghi lại một lần gọi ----------

const record = { active: false, script: null, steps: [], hk: [], problems: [] };
const real = { fetch: globalThis.fetch };

// Thời gian chờ đặt cho mỗi lần gửi (AbortSignal.timeout): ghi lại; tín hiệu chỉ hủy khi tình huống cho hết giờ.
const signalTimeouts = new WeakMap();
AbortSignal.timeout = function timeout(ms) {
  const controller = new AbortController();
  signalTimeouts.set(controller.signal, { ms, controller });
  return controller.signal;
};

const timeoutError = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

// 鲸舰 giả: phản hồi lấy lần lượt trong danh sách của tình huống, hay từ một hàm theo nội dung yêu cầu (lấy lịch sử 6 loại
// cùng lúc). Lỗi ném ra ở đây bị code JPOS bắt, nên chỗ sai của bộ sinh ghi vào `problems`.
globalThis.fetch = async function fetch(input, init) {
  const url = String(input);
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
  record.hk.push({
    method: init.method, url, headers: { ...init.headers }, body: init.body, timeout: timeout ? timeout.ms : null, reply,
  });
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
const BODY_TIMEOUT = { kind: "body-timeout", status: 200, headers: {} };
const BODY_RESET = { kind: "body-reset", status: 200, headers: {} };
/** Kết quả thành công; `extra` thêm hay thay trường ở ngoài `data` (page, totalRecord…). */
const ok = (data, extra = {}) => reply(200, JSON.stringify({ success: true, msg: "", code: 0, data, desc: "", ...extra }), "OK");
/** 鲸舰 từ chối: HTTP 200, `success: false`. */
const refused = (code, msg, extra = {}) =>
  reply(200, JSON.stringify({ success: false, msg, code, data: null, desc: "", ...extra }), "OK");

// ---------- Dữ liệu mẫu ----------

const WAREHOUSE = "wh-store-1";
const OTHER_WAREHOUSE = "wh-store-2";
const SHOP = 101;
const OTHER_SHOP = 102;
const DEVICE = "device-1";
const DEVICE_OTHER = "device-2";
const DEVICE_LOCKED = "device-3";
const credentialOf = (deviceId) => `credential-of-${deviceId}`;
const deviceAuth = (deviceId = DEVICE) => ({ device_id: deviceId, device_credential: credentialOf(deviceId) });

const NEW_PHONE = "0900000001";
const NEW_UID = "f0e1d2c3b4a5968778695a4b3c2d1e0f";
const AN = "uid-an";
const AN_PHONE = "0900000011";
const BINH = "uid-binh";
const BINH_PHONE = "0900000012";
const CHI = "uid-chi";
const CHI_PHONE = "0900000013";
const DUNG = "uid-dung";
const DUNG_PHONE = "0900000014";
const GIANG = "uid-giang";
const GIANG_PHONE = "0900000016";
const memberPath = (uid) => `pos_members/${uid}`;
const op = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const changePath = (number) => `pos_member_profile_changes/${op(number)}`;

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

/** Hồ sơ kiểu cũ (`saveStoredMemberProfile`): chưa có số bản, biệt danh, trạng thái đồng bộ. */
function legacyMember(uid, profile = {}, overrides = {}) {
  return {
    ...without(
      member(uid, profile), "profileRevision", "remoteConfirmedRevision", "remoteSnapshot", "syncStatus", "syncLease",
      "nickName",
    ),
    ...overrides,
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

const CHI_PROFILE = {
  fullName: "Lê Thị Chi", phone: CHI_PHONE, nickName: "Chi", gender: "FEMALE", birthDate: "1992-03-04", email: null,
};

/** Một lần sửa hồ sơ của An, đã sang 鲸舰. */
function change(number, overrides = {}) {
  return {
    operationId: op(number), memberUid: AN, memberMid: `mid-${AN}`, warehouseId: WAREHOUSE, shopId: SHOP, deviceId: DEVICE,
    revision: number, baseRevision: number - 1, before: { ...AN_PROFILE, nickName: `An ${number - 1}` },
    after: { ...AN_PROFILE, nickName: `An ${number}` }, changedFields: ["nickName"], status: "SYNCED", phoneStep: "DONE",
    profileStep: "DONE", attemptCount: 1, nextAttemptAt: iso(NOW - DAY_MS + number * MINUTE_MS), lastError: null,
    createdBy: "user-1", createdByName: "Thu Ngân Một", createdAt: iso(NOW - DAY_MS + number * MINUTE_MS),
    updatedAt: iso(NOW - DAY_MS + number * MINUTE_MS), completedAt: iso(NOW - DAY_MS + number * MINUTE_MS), ...overrides,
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
    "users/user-5": user({ username: "edit", email: "edit@example.invalid", full_name: "Chỉ Sửa", employee_id: "E005" }),
    "users/user-6": user({ username: "nologin", email: "nologin@example.invalid", full_name: "Không Bán", employee_id: "E006" }),
    "users/user-7": user({ username: "history", email: "history@example.invalid", full_name: "Chỉ Xem Sửa", employee_id: "E007" }),
    "users/user-8": user({ username: "text", email: "text@example.invalid", full_name: "Quyền Dạng Chuỗi", employee_id: "E008" }),
    "users/user-9": user({ username: "locked", email: "locked@example.invalid", full_name: "Bị Khóa", employee_id: "E009", status: "SUSPENDED" }),
    "roles/editor": {
      is_deleted: false,
      permissions: {
        "pos.login": true, "pos.members.edit": true, "pos.members.history": true, "pos.members.retry_sync": true,
      },
    },
    "roles/viewer": { is_deleted: false, permissions: { "pos.login": true } },
    "roles/admin": { is_deleted: false, permissions: { "*": true } },
    "roles/edit_only": { is_deleted: false, permissions: { "pos.login": true, "pos.members.edit": true } },
    "roles/no_login": {
      is_deleted: false,
      permissions: { "pos.members.edit": true, "pos.members.history": true, "pos.members.retry_sync": true },
    },
    "roles/history_only": { is_deleted: false, permissions: { "pos.login": true, "pos.members.history": true } },
    "roles/text": {
      is_deleted: false,
      permissions: { "pos.login": true, "pos.members.edit": "true", "pos.members.history": 1, "pos.members.retry_sync": "true" },
    },
    "user_warehouse_roles/assign-1": assignment(),
    "user_warehouse_roles/assign-2": assignment({ user_id: "user-2", role_id: "viewer" }),
    "user_warehouse_roles/assign-3": assignment({ user_id: "user-3", warehouse_id: OTHER_WAREHOUSE }),
    "user_warehouse_roles/assign-4": assignment({ user_id: "user-4", role_id: "admin", warehouse_id: null }),
    "user_warehouse_roles/assign-5": assignment({ user_id: "user-5", role_id: "edit_only" }),
    "user_warehouse_roles/assign-6": assignment({ user_id: "user-6", role_id: "no_login" }),
    "user_warehouse_roles/assign-7": assignment({ user_id: "user-7", role_id: "history_only" }),
    "user_warehouse_roles/assign-8": assignment({ user_id: "user-8", role_id: "text" }),
    "user_warehouse_roles/assign-9": assignment({ user_id: "user-9" }),
    [`warehouses/${WAREHOUSE}`]: {
      name: "Landmark Store", code: "LM81", type: "STORE", status: "ACTIVE", is_deleted: false, address: "Q1",
    },
    [`warehouses/${OTHER_WAREHOUSE}`]: { name: "Beta Store", code: "BT01", type: "STORE", status: "ACTIVE", is_deleted: false },
    [`pos_devices/${DEVICE}`]: device(DEVICE),
    [`pos_devices/${DEVICE_OTHER}`]: device(DEVICE_OTHER, { warehouse_id: OTHER_WAREHOUSE }),
    [`pos_devices/${DEVICE_LOCKED}`]: device(DEVICE_LOCKED, { status: "REVOKED" }),
    [memberPath(AN)]: member(AN),
    [memberPath(BINH)]: legacyMember(BINH, {
      fullName: "Trần Bình", phone: BINH_PHONE, gender: "MALE", birthDate: "1988-08-08", email: "binh@example.invalid",
    }),
    [memberPath(CHI)]: importedMember(CHI, CHI_PROFILE),
    [memberPath(DUNG)]: member(DUNG, { fullName: "Phạm Dũng", phone: DUNG_PHONE, nickName: "Dũng" }, { shopId: OTHER_SHOP }),
    [memberPath("uid-dup-1")]: member("uid-dup-1", { phone: "0900000015" }),
    [memberPath("uid-dup-2")]: member("uid-dup-2", { phone: "0900000015" }),
    [memberPath(GIANG)]: member(
      GIANG, { fullName: "Đỗ Giang", phone: GIANG_PHONE, nickName: "Giang" },
      { warehouseId: OTHER_WAREHOUSE, profileRevision: 1, remoteConfirmedRevision: 1 },
    ),
  };
}

/** Nền cho gợi ý số điện thoại: nhiều hồ sơ cùng đầu số, số trùng, số kiểu lạ, và các lần đăng ký đang dở. */
function searchState() {
  const suggestion = (uid, phone, overrides = {}) => [memberPath(uid), {
    ...member(uid, { phone, fullName: `Khách ${uid}` }), ...overrides,
  }];
  const registration = (id, phone, state, overrides = {}) => [`pos_member_registration_requests/${id}`, {
    registrationId: id, shopId: SHOP, warehouseId: WAREHOUSE, phone, fullName: `Đăng ký ${phone}`, state,
    createdAt: iso(NOW - MINUTE_MS), ...overrides,
  }];
  return {
    ...without(baseState(), ...[AN, BINH, CHI, DUNG, "uid-dup-1", "uid-dup-2", GIANG].map(memberPath)),
    ...Object.fromEntries([
      suggestion("m-01", "0900100001", { hkSnapshot: { isEnabled: true } }),
      suggestion("m-02", "0900100002", { hkSnapshot: { isEnabled: false } }),
      suggestion("m-03", "0900100003", { hkSnapshot: { isEnabled: "true" } }),
      suggestion("m-04", "0900100004", { hkSnapshot: null }),
      suggestion("m-05", "0900100005", { fullName: null }),
      suggestion("m-06", "0900100006", { fullName: 12345 }),
      suggestion("m-07", "0900100007", { shopId: OTHER_SHOP }),
      suggestion("m-08", "0900100008", { shopId: "101" }),
      suggestion("m-09", "0900100009", { warehouseId: OTHER_WAREHOUSE }),
      suggestion("m-10", "0900100010"),
      suggestion("m-11", "0900100011"),
      suggestion("m-12", "0900100012"),
      suggestion("m-13", "0900100013"),
      suggestion("m-14", "0900100014"),
      suggestion("m-15", 900100015),
      suggestion("m-16", null),
      suggestion("b-2", "0900200001"),
      suggestion("B-1", "0900200001"),
      suggestion("b_1", "0900200001"),
      suggestion("b1", "0900200001"),
      suggestion("C9", "0900200002"),
      suggestion("c8", "0900200002"),
      registration("reg-1", "0900200000", "PREPARED"),
      registration("reg-2", "0900200001", "HK_IN_FLIGHT"),
      registration("reg-3", "0900200003", "NEEDS_REVIEW"),
      registration("reg-4", "0900200004", "HK_CONFIRMED", { fullName: null }),
      registration("reg-5", "0900200005", "COMPLETED"),
      registration("reg-6", "0900200006", "PREPARED", { warehouseId: OTHER_WAREHOUSE }),
      registration("reg-7", "0900200007", "PREPARED", { shopId: OTHER_SHOP }),
      registration("reg-8", "0900200003", "PREPARED"),
    ]),
  };
}

/** Nền có 45 lần sửa hồ sơ An, để kiểm lấy trang. */
function historyState() {
  return {
    ...baseState(),
    [memberPath(AN)]: member(AN, { nickName: "An 45" }, { profileRevision: 45, remoteConfirmedRevision: 45 }),
    ...Object.fromEntries(Array.from({ length: 45 }, (_, index) => [changePath(index + 1), change(index + 1)])),
    [changePath(901)]: change(901, { memberUid: GIANG, revision: 44 }),
  };
}

/** Lần sửa đầu hàng đợi đã dừng (NEEDS_ACTION), hai lần sau đang chờ. */
const STUCK = {
  [memberPath(AN)]: member(
    AN, { fullName: "Nguyễn An Ba", phone: "0900000021" },
    { profileRevision: 6, remoteConfirmedRevision: 3, remoteSnapshot: AN_PROFILE, syncStatus: "NEEDS_ACTION" },
  ),
  [changePath(4)]: change(4, {
    before: AN_PROFILE, after: { ...AN_PROFILE, phone: "0900000021" }, changedFields: ["phone"], status: "NEEDS_ACTION",
    phoneStep: "PENDING", profileStep: "DONE", lastError: "Số điện thoại bị trùng", completedAt: null,
  }),
  [changePath(5)]: change(5, {
    before: { ...AN_PROFILE, phone: "0900000021" }, after: { ...AN_PROFILE, phone: "0900000021", fullName: "Nguyễn An Hai" },
    changedFields: ["fullName"], status: "PENDING", phoneStep: "DONE", profileStep: "PENDING", completedAt: null,
  }),
  [changePath(6)]: change(6, {
    before: { ...AN_PROFILE, phone: "0900000021", fullName: "Nguyễn An Hai" },
    after: { ...AN_PROFILE, phone: "0900000021", fullName: "Nguyễn An Ba" },
    changedFields: ["fullName"], status: "RETRY_WAIT", phoneStep: "DONE", profileStep: "PENDING", completedAt: null,
  }),
};

const BASES = { main: baseState(), search: searchState(), history: historyState() };

/** Kết quả tra theo số điện thoại (`member_getmember_phone`): một thành viên, tài khoản ở từng cửa hàng trong `items`. */
function byPhone(overrides = {}, item = {}) {
  return {
    mid: "MID-0001", phone: NEW_PHONE, realName: "Trần Thị Bé", sex: "female", birthday: "1995-05-06 00:00:00", email: null,
    items: [{
      shopId: SHOP, shopName: "Cửa hàng số 1", uid: NEW_UID, levelName: "Thường",
      storedValues: [{ category: 101, value: 50000 }, { category: 106, value: 12 }, { category: 104, value: 3.5 }], ...item,
    }],
    ...overrides,
  };
}

/** Kết quả tra theo uid hay mã thẻ (`member_getmember_uid`, `member_getmember_membercode`): tài khoản ở một cửa hàng. */
function byUid(overrides = {}) {
  return {
    uid: NEW_UID, memberCode: "", nickName: "Bé", email: " Be.Tran@Example.INVALID ", birthday: "1995-05-06 00:00:00",
    phone: NEW_PHONE, realName: "Trần Thị Bé", sex: "female", levelName: "Bạc",
    storedValue: [
      { category: 1, value: 50000 }, { category: 2, value: "1500" }, { category: 6, value: 12 }, { category: 4, value: 3.5 },
      { category: 7, value: 9 },
    ],
    ...overrides,
  };
}

/** Hồ sơ An như 鲸舰 đang có. */
const anRemote = (overrides = {}) => byUid({
  uid: AN, realName: "Nguyễn Văn An", nickName: "An", phone: AN_PHONE, sex: "male", birthday: "1990-01-02",
  email: "an@example.invalid", ...overrides,
});
const binhRemote = (overrides = {}) => byUid({
  uid: BINH, realName: "Trần Bình", nickName: "", phone: BINH_PHONE, sex: 1, birthday: "1988-08-08",
  email: "binh@example.invalid", ...overrides,
});
const chiRemote = (overrides = {}) => byUid({
  uid: CHI, realName: "Lê Thị Chi", nickName: "Chi", phone: CHI_PHONE, sex: "2", birthday: "1992-03-04", email: "",
  ...overrides,
});

const logRow = (createTime, overrides = {}) => ({
  createTime, flowType: 2, businessType: 2001, businessTypeName: "Chơi máy", beforeAmount: 10, amount: -1, afterAmount: 9,
  remark: "Máy số 3", ...overrides,
});

// ---------- Các lần gọi ----------

const scope = (overrides = {}) => ({ shopId: SHOP, warehouseId: WAREHOUSE, ...overrides });
const search = (prefix, overrides = {}) => scope({ prefix, ...overrides });
const phone = (query, overrides = {}) => scope({ mode: "PHONE", query, ...overrides });
const card = (query, overrides = {}) => scope({ mode: "CARD", query, ...overrides });
const account = (overrides = {}) => scope({ uid: AN, ...overrides });
const log = (overrides = {}) => account({
  storedCategory: 6, startTime: "2026-12-01 00:00:00", endTime: "2026-12-14 23:59:59", page: 1, limit: 20, ...overrides,
});
const history = (overrides = {}) => account({ summaryOnly: false, ...overrides });
const edit = (overrides = {}) => account({ operationId: op(101), baseRevision: 3, ...AN_PROFILE, ...overrides });
const retry = (number, overrides = {}) => account({ operationId: op(number), ...overrides });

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
    mockUrl: options.mockUrl ?? "",
    hk: options.hk ?? [],
  };
}

const SAMPLES = {
  searchMemberPhones: search("090"),
  lookupMember: phone(AN_PHONE),
  getMemberCards: account(),
  getMemberPassTickets: account(),
  getMemberStoredValueHistory: log(),
  fetchMemberProfileHistory: history(),
  updateMemberProfileLocal: edit(),
  updateMemberProfileSyncRetry: retry(1),
};

function frameCalls(add) {
  for (const [action, payload] of Object.entries(SAMPLES)) {
    add(`frame_${action}_not_signed_in`, action, payload, { uid: null });
    add(`frame_${action}_other_store`, action, { ...payload, warehouseId: OTHER_WAREHOUSE });
    add(`frame_${action}_no_payload`, action, undefined);
    add(`frame_${action}_null_payload`, action, null);
    add(`frame_${action}_user_other_store`, action, payload, { uid: "user-3" });
    add(`frame_${action}_user_without_login`, action, payload, { uid: "user-6" });
    add(`frame_${action}_user_missing`, action, payload, { uid: "user-none" });
    add(`frame_${action}_user_suspended`, action, payload, { uid: "user-9" });
  }
  add("frame_no_device", "lookupMember", phone(AN_PHONE), { data: { action: "lookupMember", payload: phone(AN_PHONE) } });
  add("frame_wrong_credential", "lookupMember", phone(AN_PHONE), {
    data: {
      device_auth: { device_id: DEVICE, device_credential: "khac" }, action: "lookupMember", payload: phone(AN_PHONE),
    },
  });
  add("frame_device_locked", "lookupMember", phone(AN_PHONE), { device: DEVICE_LOCKED });
  add("frame_device_locked_not_signed_in", "lookupMember", phone(AN_PHONE), { device: DEVICE_LOCKED, uid: null });
  add("frame_warehouse_number", "lookupMember", phone(AN_PHONE, { warehouseId: 7 }));
  add("frame_payload_array", "lookupMember", [phone(AN_PHONE)]);
  add("frame_payload_text", "updateMemberProfileLocal", "uid-an");
  add("frame_history_payload_text", "fetchMemberProfileHistory", "uid-an");
  add("frame_retry_payload_text", "updateMemberProfileSyncRetry", "uid-an");
  add("frame_search_payload_text", "searchMemberPhones", "0900");
  add("frame_user_record_broken", "getMemberCards", account(), {
    set: { "users/user-1": without(user(), "employee_id") },
  });
}

function searchCalls(add) {
  const at = (options = {}) => ({ base: "search", ...options });
  add("search_ten_results", "searchMemberPhones", search("0900100"), at());
  add("search_three_digits", "searchMemberPhones", search("090"), at());
  add("search_one_phone", "searchMemberPhones", search("0900100002"), at());
  add("search_pending_and_same_phone", "searchMemberPhones", search("0900200"), at());
  add("search_no_result", "searchMemberPhones", search("0911"), at());
  add("search_trimmed_prefix", "searchMemberPhones", search(" 0900100010\n"), at());
  add("search_phone_stored_as_number", "searchMemberPhones", search("900100015"), at());
  // Số toàn chữ số 9 sau phần đã gõ vẫn phải ra: mốc cuối của khoảng đứng sau mọi chữ số.
  add("search_nines_after_prefix", "searchMemberPhones", search("0900300"), at({
    set: { [memberPath("m-nines")]: member("m-nines", { phone: "0900300999", fullName: "Khách số chín" }) },
  }));
  add("search_other_store_of_shop", "searchMemberPhones", search("0900200", { warehouseId: OTHER_WAREHOUSE }), at({
    device: DEVICE_OTHER, uid: "user-3",
  }));
  add("search_admin", "searchMemberPhones", search("0900100001"), at({ uid: "user-4" }));
  add("search_login_only", "searchMemberPhones", search("0900100001"), at({ uid: "user-2" }));
  add("search_shop_as_text", "searchMemberPhones", search("0900100001", { shopId: " 101 " }), at());
  add("search_shop_other", "searchMemberPhones", search("0900100001", { shopId: OTHER_SHOP }), at());
  add("search_shop_missing", "searchMemberPhones", without(search("0900100001"), "shopId"), at());
  add("search_shop_not_configured", "searchMemberPhones", search("0900100001"), at({ shopId: null }));
  add("search_shop_checked_before_access", "searchMemberPhones", search("0900100001", { shopId: 7 }), at({ uid: "user-6" }));
  add("search_prefix_two_digits", "searchMemberPhones", search("09"), at());
  add("search_prefix_sixteen_digits", "searchMemberPhones", search("0900100001000000"), at());
  add("search_prefix_letters", "searchMemberPhones", search("0900a"), at());
  add("search_prefix_plus", "searchMemberPhones", search("+84900"), at());
  add("search_prefix_arabic_digits", "searchMemberPhones", search("٠٩٠٠"), at());
  add("search_prefix_number", "searchMemberPhones", search(900), at());
  add("search_prefix_missing", "searchMemberPhones", scope(), at());
  add("search_warehouse_empty", "searchMemberPhones", search("0900", { warehouseId: "" }), at({ data: {
    device_auth: deviceAuth(), action: "searchMemberPhones", payload: without(search("0900"), "warehouseId"),
  } }));
}

function lookupCalls(add) {
  const threeCalls = (first = byPhone(), second = byPhone(), third = byUid()) => [ok(first), ok(second), ok(third)];
  const added = (name, payload, hk, options = {}) => add(name, "lookupMember", payload, { hk, ...options });

  // Số chưa có hồ sơ trên POS: 3 lượt gọi (số điện thoại, số điện thoại, uid), rồi tạo hồ sơ.
  added("lookup_phone_new", phone(NEW_PHONE), threeCalls());
  added("lookup_phone_new_login_only", phone(NEW_PHONE), threeCalls(), { uid: "user-2" });
  added("lookup_phone_new_admin", phone(NEW_PHONE), threeCalls(), { uid: "user-4" });
  added("lookup_phone_spaced", phone(" (090) 000-00.01 "), threeCalls());
  added("lookup_phone_international", phone("+84 900 000 001"), threeCalls(
    byPhone({ phone: "+84900000001" }), byPhone({ phone: "+84900000001" }), byUid({ phone: "+84900000001" }),
  ));
  added("lookup_phone_without_items", phone(NEW_PHONE), threeCalls(
    { ...without(byPhone(), "items"), uid: NEW_UID, levelName: "Vàng", storedValues: [{ category: 101, value: 1 }] },
    { ...without(byPhone(), "items"), uid: NEW_UID }, byUid(),
  ));
  added("lookup_phone_second_shop_selected", phone(NEW_PHONE), threeCalls(
    byPhone({ items: [{ shopId: OTHER_SHOP, uid: "uid-o-shop-2" }, byPhone().items[0]] }),
    byPhone({ items: [{ shopId: String(OTHER_SHOP), uid: "uid-o-shop-2" }, byPhone({}, { shopId: " 101 " }).items[0]] }),
  ));
  added("lookup_phone_mid_from_second_call", phone(NEW_PHONE), threeCalls(byPhone({ mid: null }), byPhone({ mid: " MID-2 " })));
  added("lookup_phone_mid_blank_in_second_call", phone(NEW_PHONE), threeCalls(byPhone(), byPhone({ mid: "  " })));
  added("lookup_phone_no_mid", phone(NEW_PHONE), threeCalls(byPhone({ mid: null }), byPhone({ mid: null })));
  added("lookup_phone_unknown_gender_no_birthday", phone(NEW_PHONE), threeCalls(
    byPhone(), byPhone(), without(byUid({ sex: "3", birthday: "", email: "", realName: "" }), "nickName"),
  ));
  added("lookup_phone_no_nickname_at_all", phone(NEW_PHONE), threeCalls(byPhone(), byPhone(), without(byUid(), "nickName")));
  added("lookup_phone_nickname_from_first_call", phone(NEW_PHONE), threeCalls(
    byPhone({ nickName: "Tên gọi 1" }), byPhone(), without(byUid(), "nickName"),
  ));
  added("lookup_phone_nickname_null", phone(NEW_PHONE), threeCalls(byPhone(), byPhone(), byUid({ nickName: null })));
  added("lookup_phone_changed_phone_in_full_call", phone(NEW_PHONE), threeCalls(byPhone(), byPhone(), byUid({ phone: "0900000002" })));

  // 鲸舰 không trả được ở lượt đầu.
  added("lookup_phone_not_found", phone(NEW_PHONE), [refused(1001, "Thành viên không tồn tại")]);
  added("lookup_phone_not_found_trimmed", phone(NEW_PHONE), [refused(1001, "  Thành viên không tồn tại \n")]);
  added("lookup_phone_not_found_desc", phone(NEW_PHONE), [refused(1002, "  ", { desc: " Không có dữ liệu " })]);
  added("lookup_phone_not_found_default", phone(NEW_PHONE), [refused(1003, "")]);
  added("lookup_phone_not_found_no_code", phone(NEW_PHONE), [reply(200, "{\"success\":false}")]);
  added("lookup_phone_success_without_data", phone(NEW_PHONE), [ok(null)]);
  added("lookup_phone_message_is_number", phone(NEW_PHONE), [refused(1004, 5)]);
  added("lookup_phone_network", phone(NEW_PHONE), [NETWORK]);
  added("lookup_phone_timeout", phone(NEW_PHONE), [TIMEOUT]);
  added("lookup_phone_body_timeout", phone(NEW_PHONE), [BODY_TIMEOUT]);
  added("lookup_phone_body_reset", phone(NEW_PHONE), [BODY_RESET]);
  added("lookup_phone_http_502", phone(NEW_PHONE), [reply(502, "<html>Bad Gateway</html>", "Bad Gateway")]);
  added("lookup_phone_http_500_no_reason", phone(NEW_PHONE), [reply(500, "{\"success\":true}")]);
  added("lookup_phone_bad_json", phone(NEW_PHONE), [reply(200, "<html>dang bao tri</html>")]);
  added("lookup_phone_empty_body", phone(NEW_PHONE), [reply(200, "")]);
  added("lookup_phone_json_null", phone(NEW_PHONE), [reply(200, "null")]);
  added("lookup_phone_json_text", phone(NEW_PHONE), [reply(200, "\"ok\"")]);
  added("lookup_phone_json_array", phone(NEW_PHONE), [reply(200, "[]")]);
  added("lookup_phone_not_in_shop", phone(NEW_PHONE), [ok(byPhone({}, { shopId: OTHER_SHOP }))]);
  added("lookup_phone_items_empty", phone(NEW_PHONE), [ok(byPhone({ items: [] }))]);
  added("lookup_phone_without_uid", phone(NEW_PHONE), [ok(byPhone({}, { uid: "  " }))]);
  added("lookup_phone_birthday_is_number", phone(NEW_PHONE), [ok(byPhone({ birthday: 19950506 }))]);
  added("lookup_phone_item_is_null", phone(NEW_PHONE), [ok(byPhone({ items: [null] }))]);

  added("lookup_phone_not_found_code_null", phone(NEW_PHONE), [refused(null, "Không có mã lỗi")]);
  added("lookup_phone_success_as_text", phone(NEW_PHONE), [ok(byPhone(), { success: "yes" }), ok(byPhone()), ok(byUid())]);
  added("lookup_phone_answer_with_bom", phone(NEW_PHONE), [
    reply(200, `\ufeff${JSON.stringify({ success: true, code: 0, data: byPhone() })}`), ok(byPhone()), ok(byUid()),
  ]);

  // Lượt thứ hai (kiểm thành viên thuộc cửa hàng): lỗi mạng ở đây JPOS không bọc, nên thành lỗi chung.
  added("lookup_phone_second_network", phone(NEW_PHONE), [ok(byPhone()), NETWORK]);
  added("lookup_phone_second_timeout", phone(NEW_PHONE), [ok(byPhone()), TIMEOUT]);
  added("lookup_phone_second_http_500", phone(NEW_PHONE), [ok(byPhone()), reply(500, "", "Internal Server Error")]);
  added("lookup_phone_second_refused", phone(NEW_PHONE), [ok(byPhone()), refused(1001, "Không tìm thấy")]);
  added("lookup_phone_second_other_uid", phone(NEW_PHONE), [ok(byPhone()), ok(byPhone({}, { uid: "uid-khac" }))]);
  added("lookup_phone_second_other_shop_only", phone(NEW_PHONE), [ok(byPhone()), ok(byPhone({}, { shopId: OTHER_SHOP }))]);
  added("lookup_phone_second_without_data", phone(NEW_PHONE), [ok(byPhone()), ok(null)]);
  added("lookup_phone_second_items_not_list", phone(NEW_PHONE), [ok(byPhone()), ok(byPhone({ items: { uid: NEW_UID } }))]);

  // Lượt thứ ba (đọc đủ hồ sơ theo uid).
  added("lookup_phone_third_network", phone(NEW_PHONE), [ok(byPhone()), ok(byPhone()), NETWORK]);
  added("lookup_phone_third_timeout", phone(NEW_PHONE), [ok(byPhone()), ok(byPhone()), TIMEOUT]);
  added("lookup_phone_third_refused", phone(NEW_PHONE), [ok(byPhone()), ok(byPhone()), refused(1005, "Lỗi hệ thống")]);
  added("lookup_phone_third_other_uid", phone(NEW_PHONE), [ok(byPhone()), ok(byPhone()), ok(byUid({ uid: "uid-khac" }))]);
  added("lookup_phone_third_not_in_shop", phone(NEW_PHONE), [ok(byPhone()), ok(byPhone()), ok(byUid({ items: [] }))]);
  added("lookup_phone_third_birthday_is_number", phone(NEW_PHONE), [ok(byPhone()), ok(byPhone()), ok(byUid({ birthday: 19950506 }))]);
  added("lookup_phone_third_email_is_number", phone(NEW_PHONE), [ok(byPhone()), ok(byPhone()), ok(byUid({ email: 7 }))]);

  // `success: false` mà vẫn kèm dữ liệu đúng: vẫn là từ chối, ở cả ba lượt.
  added("lookup_phone_refused_with_data", phone(NEW_PHONE), [refused(1006, "Đã khóa", { data: byPhone() })]);
  added("lookup_phone_second_refused_with_data", phone(NEW_PHONE), [
    ok(byPhone()), refused(1006, "Đã khóa", { data: byPhone() }),
  ]);
  added("lookup_phone_third_refused_with_data", phone(NEW_PHONE), [
    ok(byPhone()), ok(byPhone()), refused(1006, "Đã khóa", { data: byUid() }),
  ]);

  // Số đã có một hồ sơ: một lượt theo uid. Hồ sơ có số bản thì giữ thông tin đã sửa tại POS.
  const anEdited = (overrides = {}) => ({
    [memberPath(AN)]: member(AN, {
      fullName: "Nguyễn An Mới", nickName: "An Mới", gender: "MALE", birthDate: "1991-01-01", email: "moi@example.invalid",
    }, { profileRevision: 4, syncStatus: "PENDING", remoteSnapshot: AN_PROFILE, ...overrides }),
  });
  added("lookup_phone_known", phone(AN_PHONE), [ok(anRemote())]);
  added("lookup_phone_known_keeps_local_edit", phone(AN_PHONE), [ok(anRemote({ memberCode: "CARD-AN", mid: "MID-AN" }))], { set: anEdited() });
  added("lookup_phone_known_fills_mid", phone(AN_PHONE), [ok(anRemote({ mid: "MID-AN" }))], { set: anEdited({ mid: null }) });
  added("lookup_phone_known_fills_blank_mid", phone(AN_PHONE), [ok(anRemote({ mid: " MID-AN " }))], { set: anEdited({ mid: "" }) });
  added("lookup_phone_known_still_without_mid", phone(AN_PHONE), [ok(anRemote())], { set: anEdited({ mid: null }) });
  added("lookup_phone_known_card_from_profile", phone(AN_PHONE), [ok(anRemote())], { set: anEdited({ memberCode: "CARD-CU" }) });
  added("lookup_phone_known_fields_missing", phone(AN_PHONE), [ok(anRemote())], {
    set: { [memberPath(AN)]: without(member(AN), "remoteConfirmedRevision", "syncStatus", "nickName", "email", "memberCode") },
  });
  added("lookup_phone_known_revision_zero", phone(AN_PHONE), [ok(anRemote())], {
    set: anEdited({ profileRevision: 0, remoteConfirmedRevision: 0, syncStatus: "NEEDS_ACTION" }),
  });
  added("lookup_phone_known_revision_null", phone(AN_PHONE), [ok(anRemote())], { set: anEdited({ profileRevision: null }) });
  added("lookup_phone_known_other_store", phone(GIANG_PHONE), [ok(byUid({ uid: GIANG, phone: GIANG_PHONE, realName: "Đỗ Giang" }))]);
  added("lookup_phone_legacy_same", phone(BINH_PHONE), [ok(binhRemote())]);
  added("lookup_phone_legacy_nickname_differs", phone(BINH_PHONE), [ok(binhRemote({ nickName: "Bình" }))]);
  added("lookup_phone_legacy_differs", phone(BINH_PHONE), [ok(binhRemote({ email: "khac@example.invalid", birthday: "", mid: "MID-B" }))]);
  added("lookup_phone_legacy_unknown_fields_kept", phone(BINH_PHONE), [ok(binhRemote({ nickName: "Trần Bình" }))], {
    set: { [memberPath(BINH)]: {
      ...BASES.main[memberPath(BINH)], ghiChu: "khách quen", tags: ["vip", 1, 2.5], lastVisit: { $timestamp: "2026-12-01T03:04:05.678Z" },
    } },
  });
  added("lookup_phone_legacy_without_warehouse", phone(BINH_PHONE), [ok(binhRemote())], {
    set: { [memberPath(BINH)]: without(BASES.main[memberPath(BINH)], "warehouseId") },
  });
  added("lookup_phone_legacy_minimal", phone(BINH_PHONE), [ok(binhRemote())], {
    set: { [memberPath(BINH)]: { shopId: SHOP, phone: BINH_PHONE, warehouseId: WAREHOUSE, mid: "", memberCode: "" } },
  });
  added("lookup_phone_imported", phone(CHI_PHONE), [ok(chiRemote())]);
  added("lookup_phone_imported_differs", phone(CHI_PHONE), [ok(chiRemote({ email: "chi@example.invalid", realName: "Lê Chi" }))]);
  added("lookup_phone_imported_assigned", phone(CHI_PHONE), [ok(chiRemote({ email: "chi@example.invalid" }))], {
    set: { [memberPath(CHI)]: importedMember(CHI, CHI_PROFILE, { hkImportUnassigned: false, warehouseId: OTHER_WAREHOUSE }) },
  });
  added("lookup_phone_known_not_found", phone(AN_PHONE), [refused(1001, "Không tồn tại")]);
  added("lookup_phone_known_other_uid", phone(AN_PHONE), [ok(anRemote({ uid: "uid-khac" }))]);
  added("lookup_phone_known_uid_spaced", phone(AN_PHONE), [ok(anRemote({ uid: ` ${AN}` }))]);
  added("lookup_phone_known_without_data", phone(AN_PHONE), [ok(null)]);
  added("lookup_phone_known_network", phone(AN_PHONE), [NETWORK]);
  added("lookup_phone_known_http_503", phone(AN_PHONE), [reply(503, "", "Service Unavailable")]);
  added("lookup_phone_known_not_in_shop", phone(AN_PHONE), [ok(anRemote({ items: [{ shopId: OTHER_SHOP, uid: AN }] }))]);
  added("lookup_phone_two_profiles", phone("0900000015"), []);
  // Hồ sơ ở cửa hàng 鲸舰 khác không khớp truy vấn; uid trùng thì không được ghi đè.
  added("lookup_phone_profile_of_other_shop", phone(DUNG_PHONE), threeCalls(
    byPhone({ phone: DUNG_PHONE }, { uid: DUNG }), byPhone({ phone: DUNG_PHONE }, { uid: DUNG }), byUid({ uid: DUNG, phone: DUNG_PHONE }),
  ));
  added("lookup_phone_profile_shop_as_text", phone(AN_PHONE), threeCalls(
    byPhone({ phone: AN_PHONE }, { uid: AN }), byPhone({ phone: AN_PHONE }, { uid: AN }), anRemote(),
  ), { set: { [memberPath(AN)]: member(AN, {}, { shopId: "101" }) } });

  // Chọn một gợi ý (selectedUid).
  added("lookup_selected", phone(AN_PHONE, { selectedUid: AN }), [ok(anRemote())]);
  added("lookup_selected_legacy", phone(BINH_PHONE, { selectedUid: BINH }), [ok(binhRemote())]);
  added("lookup_selected_one_of_two", phone("0900000015", { selectedUid: "uid-dup-2" }), [ok(byUid({ uid: "uid-dup-2", phone: "0900000015" }))]);
  added("lookup_selected_missing", phone(AN_PHONE, { selectedUid: "uid-none" }), []);
  added("lookup_selected_other_phone", phone(BINH_PHONE, { selectedUid: AN }), []);
  added("lookup_selected_other_shop", phone(DUNG_PHONE, { selectedUid: DUNG }), []);
  added("lookup_selected_refused", phone(AN_PHONE, { selectedUid: AN }), [refused(1001, "Không tồn tại")]);
  added("lookup_selected_other_uid", phone(AN_PHONE, { selectedUid: AN }), [ok(anRemote({ uid: "uid-khac" }))]);
  added("lookup_selected_network", phone(AN_PHONE, { selectedUid: AN }), [NETWORK]);
  added("lookup_selected_birthday_is_number", phone(AN_PHONE, { selectedUid: AN }), [ok(anRemote({ birthday: 1 }))]);
  const chiScoped = (overrides = {}, item = {}) => byPhone({ phone: CHI_PHONE, mid: "MID-CHI", ...overrides }, { uid: CHI, ...item });
  added("lookup_selected_imported", phone(CHI_PHONE, { selectedUid: CHI }), [ok(chiRemote()), ok(chiScoped())]);
  // Lượt kiểm cửa hàng hỏi theo số điện thoại 鲸舰 vừa trả, không phải số thu ngân gõ.
  added("lookup_selected_imported_phone_from_hk", phone(CHI_PHONE, { selectedUid: CHI }), [
    ok(chiRemote({ phone: "0900000099" })), ok(chiScoped({ phone: "0900000099" })),
  ]);
  added("lookup_selected_imported_mid_blank", phone(CHI_PHONE, { selectedUid: CHI }), [ok(chiRemote({ mid: "MID-UID" })), ok(chiScoped({ mid: " " }))]);
  added("lookup_selected_imported_not_in_shop", phone(CHI_PHONE, { selectedUid: CHI }), [ok(chiRemote()), ok(chiScoped({}, { shopId: OTHER_SHOP }))]);
  added("lookup_selected_imported_other_uid", phone(CHI_PHONE, { selectedUid: CHI }), [ok(chiRemote()), ok(chiScoped({}, { uid: "uid-khac" }))]);
  added("lookup_selected_imported_without_items", phone(CHI_PHONE, { selectedUid: CHI }), [ok(chiRemote()), ok(without(chiScoped(), "items"))]);
  added("lookup_selected_imported_refused", phone(CHI_PHONE, { selectedUid: CHI }), [ok(chiRemote()), refused(1, "Lỗi")]);
  added("lookup_selected_imported_refused_with_data", phone(CHI_PHONE, { selectedUid: CHI }), [
    ok(chiRemote()), refused(1, "Lỗi", { data: chiScoped() }),
  ]);
  added("lookup_selected_imported_network", phone(CHI_PHONE, { selectedUid: CHI }), [ok(chiRemote()), NETWORK]);

  // Thẻ: mã thẻ, hay số sê-ri.
  added("lookup_card", card("CARD-0001"), [ok(byUid({ memberCode: "CARD-0001" })), ok(byPhone()), ok(byUid())]);
  added("lookup_card_kind_given", card(" CARD-0001 ", { cardLookupKind: "MEMBER_CODE" }), [ok(byUid({ memberCode: null })), ok(byPhone()), ok(byUid())]);
  added("lookup_card_kind_null", card("CARD-0001", { cardLookupKind: null }), [ok(byUid({ memberCode: "  " })), ok(byPhone()), ok(byUid())]);
  added("lookup_card_known", card("CARD-AN"), [
    ok(anRemote({ memberCode: "CARD-AN" })), ok(byPhone({ phone: AN_PHONE, mid: "MID-AN" }, { uid: AN })), ok(anRemote()),
  ]);
  added("lookup_card_unicode", card("THẺ \"1\"\\ 🍿"), [ok(byUid()), ok(byPhone()), ok(byUid())]);
  added("lookup_card_cut_emoji", card("AB\ud83c"), [refused(1001, "Không tồn tại")]);
  added("lookup_card_without_phone", card("CARD-0001"), [
    ok(byUid({ phone: null })), ok(byPhone({ phone: "" })), ok(byUid({ phone: "" })),
  ]);
  added("lookup_card_not_found", card("CARD-9999"), [refused(1001, "Thẻ không tồn tại")]);
  added("lookup_card_network", card("CARD-0001"), [NETWORK]);
  added("lookup_card_other_shop", card("CARD-0001"), [ok(byUid({ uid: "uid-shop-2" })), ok(byPhone())]);
  added("lookup_card_serial", card("1234567890", { cardLookupKind: "SERIAL_NUMBER" }), [
    ok(byUid({ memberCode: "CARD-0002" })), ok(byPhone()), ok(byUid()),
  ]);
  added("lookup_card_serial_no_code", card("1234567890", { cardLookupKind: "SERIAL_NUMBER" }), [ok(byUid()), ok(byPhone()), ok(byUid())]);
  added("lookup_card_serial_not_found", card("1234567890", { cardLookupKind: "SERIAL_NUMBER" }), [refused(2, "")]);

  // Thứ tự kiểm: đầu vào, mã cửa hàng, quyền ở điểm bán, rồi mới đọc Firestore và gọi 鲸舰.
  added("lookup_input_before_shop", phone("abc", { shopId: OTHER_SHOP }), []);
  added("lookup_shop_before_access", phone(NEW_PHONE, { shopId: OTHER_SHOP }), [], { uid: "user-6" });
  added("lookup_shop_not_configured", phone(NEW_PHONE), [], { shopId: null });
  added("lookup_mode_invalid", scope({ mode: "QR", query: NEW_PHONE }), []);
  added("lookup_selected_blank", phone(AN_PHONE, { selectedUid: "" }), []);
  added("lookup_selected_with_slash", phone(AN_PHONE, { selectedUid: "a/b" }), []);
  added("lookup_serial_letters", card("12A4", { cardLookupKind: "SERIAL_NUMBER" }), []);

  // Chế độ giả có sẵn của JPOS.
  const mock = (options = {}) => ({ mock: true, ...options });
  added("mock_lookup_phone_new", phone(NEW_PHONE), [], mock());
  added("mock_lookup_phone_placeholder_url", phone(NEW_PHONE), [], mock({ mockUrl: "http://[REMOTE_API_DOMAIN]/openapi/action" }));
  added("mock_lookup_card", card("CARD-0001"), [], mock());
  added("mock_lookup_card_serial", card("1234567890", { cardLookupKind: "SERIAL_NUMBER" }), [], mock());
  added("mock_lookup_phone_of_other_member", phone(AN_PHONE), [], mock());
  added("mock_lookup_selected", phone("0900000000", { selectedUid: "mock-member-account" }), [], mock({
    set: { [memberPath("mock-member-account")]: member("mock-member-account", {
      fullName: "Thành viên thử nghiệm", nickName: "Thử", phone: "0900000000", birthDate: null, email: null,
    }, { mid: "mock-member" }) },
  }));
  added("mock_lookup_legacy", phone("0900000000"), [], mock({
    set: { [memberPath("mock-member-account")]: legacyMember("mock-member-account", {
      fullName: "Thành viên thử nghiệm", phone: "0900000000", birthDate: null, email: null,
    }, { mid: "mock-member" }) },
  }));
}

function cardAndTicketCalls(add) {
  const cards = (name, payload, hk, options = {}) => add(name, "getMemberCards", payload, { hk, ...options });
  cards("cards_two", account(), [ok([
    { category: 1, memberCode: " CARD-1 ", icCard: "IC-1", remark: "Thẻ chính" },
    { category: "2", memberCode: "CARD-2", icCard: null },
  ])]);
  cards("cards_skip_without_code", account(), [ok([{ category: 1, memberCode: "" }, { memberCode: 5 }, { category: "x", memberCode: "CARD-3" }])]);
  cards("cards_none", account(), [ok([])]);
  cards("cards_uid_trimmed", account({ uid: ` ${AN} ` }), [ok([])]);
  cards("cards_shop_not_checked", account({ shopId: 999 }), [ok([])]);
  cards("cards_shop_not_configured", account(), [ok([])], { shopId: null });
  cards("cards_login_only", account(), [ok([])], { uid: "user-2" });
  cards("cards_not_a_list", account(), [ok({ cards: [] })]);
  cards("cards_without_data", account(), [ok(null)]);
  cards("cards_refused", account(), [refused(3001, "Tài khoản không tồn tại")]);
  cards("cards_refused_with_list", account(), [
    refused(3001, "Tài khoản bị khóa", { data: [{ category: 1, memberCode: "CARD-1" }] }),
  ]);
  cards("cards_refused_code_text", account(), [refused("3001", "Tài khoản không tồn tại")]);
  cards("cards_refused_without_code", account(), [reply(200, "{\"success\":false,\"msg\":\"Lỗi\"}")]);
  cards("cards_refused_code_null", account(), [refused(null, "Lỗi")]);
  cards("cards_network", account(), [NETWORK]);
  cards("cards_timeout", account(), [TIMEOUT]);
  cards("cards_http_404", account(), [reply(404, "", "Not Found")]);
  cards("cards_item_null", account(), [ok([null])]);
  cards("cards_uid_missing", scope(), []);
  cards("cards_uid_too_long", account({ uid: "u".repeat(129) }), []);
  cards("cards_shop_invalid", account({ shopId: 0 }), []);
  cards("mock_cards", account(), [], { mock: true });

  const tickets = (name, payload, hk, options = {}) => add(name, "getMemberPassTickets", payload, { hk, ...options });
  const ticket = (overrides = {}) => ({
    passticketId: "T-1", passticketName: "Vé 10 lượt", passticketCategory: 1, activeMode: 1, buyAmount: 10, enabledAmount: 8,
    buyTime: "2026-12-01 09:00:00", startTime: "2026-12-01 09:00:00", endTime: "2027-01-01 23:59:59", ...overrides,
  });
  tickets("tickets_all_categories", account({ category: null }), [ok([ticket(), ticket({ passticketId: "T-2", passticketCategory: "3" })])]);
  tickets("tickets_category_missing", account(), [ok([ticket({ passticketName: " ", buyAmount: "12", enabledAmount: null, endTime: null })])]);
  tickets("tickets_category_two", account({ category: 2 }), [ok([])]);
  tickets("tickets_category_text", account({ category: "3" }), [ok([])]);
  tickets("tickets_category_true", account({ category: true }), [ok([])]);
  tickets("tickets_category_invalid", account({ category: 4 }), []);
  tickets("tickets_category_blank", account({ category: "" }), []);
  tickets("tickets_skip_without_id", account(), [ok([ticket({ passticketId: null }), ticket({ passticketId: 7 })])]);
  tickets("tickets_refused", account(), [refused(3002, "", { desc: "Không có quyền" })]);
  tickets("tickets_refused_with_list", account(), [refused(3002, "Không có quyền", { data: [ticket()] })]);
  tickets("tickets_not_a_list", account(), [ok("khong co")]);
  tickets("tickets_network", account(), [NETWORK]);
  tickets("tickets_item_null", account(), [ok([ticket(), null])]);
  tickets("mock_tickets", account({ category: 1 }), [], { mock: true });
}

function storedValueCalls(add) {
  const added = (name, payload, hk, options = {}) => add(name, "getMemberStoredValueHistory", payload, { hk, ...options });
  const rows = [logRow("2026-12-13 20:00:00"), logRow("2026-12-12 10:00:00", { flowType: "1", amount: "5", businessType: "1001", remark: null })];
  added("log_one_category", log(), [ok(rows, { page: 1, limit: 20, totalPage: 3, totalRecord: 45 })]);
  added("log_totals_missing", log({ limit: 1 }), [ok(rows)]);
  added("log_totals_null", log({ limit: 1 }), [ok(rows, { totalPage: null, totalRecord: null })]);
  added("log_total_record_only", log({ limit: 20 }), [ok(rows, { totalRecord: 41 })]);
  added("log_totals_as_text", log(), [ok(rows, { totalPage: "3", totalRecord: "45" })]);
  added("log_total_record_as_text_only", log(), [ok(rows, { totalRecord: "45" })]);
  added("log_category_as_text", log({ storedCategory: "1", page: 2, limit: 100 }), [ok([], { totalPage: 1, totalRecord: 0 })]);
  added("log_empty", log(), [ok([])]);
  added("log_flow_type_invalid", log(), [ok([logRow("2026-12-13 20:00:00", { flowType: 3 })])]);
  added("log_amount_missing", log(), [ok([logRow("2026-12-13 20:00:00", { amount: null })])]);
  added("log_before_amount_text", log(), [ok([logRow("2026-12-13 20:00:00", { beforeAmount: "abc" })])]);
  added("log_row_null", log(), [ok([null])]);
  added("log_refused", log(), [refused(3003, "Lỗi truy vấn")]);
  added("log_refused_with_list", log(), [refused(3003, "Lỗi truy vấn", { data: rows })]);
  added("log_category_unavailable_alone", log({ storedCategory: 7 }), [refused(3004, "Lấy loại tài khoản được lưu trữ không thành công")]);
  added("log_not_a_list", log(), [ok({})]);
  added("log_network", log(), [NETWORK]);
  added("log_timeout", log(), [TIMEOUT]);
  added("log_category_invalid", log({ storedCategory: 3 }), []);
  added("log_start_after_end", log({ startTime: "2026-12-15 00:00:00" }), []);
  added("log_page_zero", log({ page: 0 }), []);

  // "Tất cả": 6 loại cùng lúc.
  const CATEGORIES = [1, 2, 4, 5, 6, 7];
  const perCategory = (build) => (body) => build(body.storedCategory, body.page, body.limit);
  const twoRows = (category) => [
    logRow(`2026-12-1${category % 4} 0${category}:00:00`, { remark: `loại ${category}` }),
    logRow("2026-12-09 12:00:00", { remark: `cùng giờ ${category}` }),
  ];
  added("log_all", log({ storedCategory: "ALL" }), perCategory((category) => ok(twoRows(category), { totalPage: 1, totalRecord: 2 })));
  added("log_all_second_page", log({ storedCategory: "ALL", page: 2, limit: 5 }), perCategory(
    (category) => ok(twoRows(category), { totalPage: 1, totalRecord: 2 }),
  ));
  const manyRows = (category, page, count = 3) => Array.from({ length: count }, (_, index) => logRow(
    `2026-12-${String(1 + ((category * 5 + page * 3 + index) % 13)).padStart(2, "0")} 08:00:00`, { remark: `${category}-${page}-${index}` },
  ));
  // Trang 3, 50 dòng: mỗi loại cần 150 dòng, tức 2 trang 100 dòng; loại chỉ có một trang thì không hỏi thêm. 6 trang đầu
  // và 2 trang thêm, mỗi trang 18 dòng: dòng 101 tới 144 là những dòng cũ nhất, có cả dòng của trang thêm.
  added("log_all_more_remote_pages", log({ storedCategory: "ALL", page: 3, limit: 50 }), perCategory(
    (category, page) => ok(manyRows(category, page, 18), { totalPage: category === 6 ? 5 : category === 1 ? 2 : 1, totalRecord: 130 }),
  ));
  // Số trang 鲸舰 trả ở dạng lạ: chữ số thành số, chữ khác và số không dương thì không hỏi thêm, số lẻ thì bỏ phần lẻ,
  // thiếu thì tính từ số dòng.
  const pageKinds = { 1: { totalPage: "2" }, 2: { totalPage: "x" }, 4: { totalPage: 2.9 }, 5: { totalRecord: 101 }, 6: { totalPage: 0 }, 7: { totalPage: -1 } };
  added("log_all_total_page_kinds", log({ storedCategory: "ALL", page: 2, limit: 100 }), perCategory(
    (category, page) => ok(manyRows(category, page, 15), { totalRecord: 20, ...pageKinds[category] }),
  ));
  added("log_all_total_page_one_and_a_half", log({ storedCategory: "ALL", page: 4, limit: 100 }), perCategory(
    (category, page) => ok(manyRows(category, page, 40), { totalPage: 2.5, totalRecord: 20 }),
  ));
  added("log_all_bad_row", log({ storedCategory: "ALL" }), perCategory((category) => (
    ok(category === 5 ? [logRow("2026-12-01 00:00:00", { flowType: 9 })] : twoRows(category), { totalPage: 1, totalRecord: 2 })
  )));
  added("log_all_small_pages", log({ storedCategory: "ALL", page: 2, limit: 7 }), perCategory(
    (category, page) => ok(manyRows(category, page), { totalPage: 1, totalRecord: 3 }),
  ));
  added("log_all_totals_as_text", log({ storedCategory: "ALL" }), perCategory((category) => ok(twoRows(category), { totalPage: "1", totalRecord: "2" })));
  added("log_all_without_totals", log({ storedCategory: "ALL", limit: 3 }), perCategory((category) => ok(twoRows(category))));
  added("log_all_time_missing", log({ storedCategory: "ALL" }), perCategory(
    (category) => ok([logRow(category === 1 ? null : `2026-12-0${category} 00:00:00`, { remark: String(category) })], { totalPage: 1, totalRecord: 1 }),
  ));
  added("log_all_skips_unavailable", log({ storedCategory: "ALL" }), perCategory((category) => (
    category === 5 ? refused(3004, "Lấy LOẠI TÀI KHOẢN ĐƯỢC LƯU TRỮ KHÔNG THÀNH CÔNG")
      : category === 7 ? refused(3005, "Invalid Stored Account Type (7)")
        : ok(twoRows(category), { totalPage: 1, totalRecord: 2 })
  )));
  added("log_all_every_category_unavailable", log({ storedCategory: "ALL" }), perCategory(() => refused(3005, "stored account type")));
  added("log_all_refused", log({ storedCategory: "ALL" }), perCategory((category) => (
    category === 4 ? refused(3003, "Lỗi truy vấn") : ok(twoRows(category), { totalPage: 1, totalRecord: 2 })
  )));
  added("log_all_network", log({ storedCategory: "ALL" }), perCategory((category) => (
    category === 2 ? NETWORK : ok(twoRows(category), { totalPage: 1, totalRecord: 2 })
  )));
  added("log_all_unavailable_on_later_page", log({ storedCategory: "ALL", page: 2, limit: 100 }), perCategory((category, page) => (
    page === 2 ? refused(3005, "stored account type") : ok(twoRows(category), { totalPage: category === 1 ? 2 : 1, totalRecord: 2 })
  )));
  assert.equal(CATEGORIES.length, 6);
  added("mock_log_one_category", log({ limit: 50 }), [], { mock: true });
  added("mock_log_all", log({ storedCategory: "ALL", page: 2, limit: 10 }), [], { mock: true });
}

function historyCalls(add) {
  const added = (name, payload, options = {}) => add(name, "fetchMemberProfileHistory", payload, { base: "history", ...options });
  const broken = (mutate) => {
    const document = clone(BASES.main[memberPath(AN)]);
    mutate(document);
    return { base: "main", set: { [memberPath(AN)]: document } };
  };
  added("history_first_page", history());
  added("history_second_page", history({ beforeRevision: 6 }));
  added("history_before_first", history({ beforeRevision: 1 }));
  added("history_exactly_forty", history({ beforeRevision: 41 }));
  added("history_forty_one", history({ beforeRevision: 42 }));
  added("history_none", history(), { base: "main" });
  added("history_summary", history({ summaryOnly: true }));
  added("history_summary_truthy", history({ summaryOnly: 1 }), { uid: "user-5" });
  added("history_summary_edit_only", history({ summaryOnly: true }), { uid: "user-5" });
  added("history_summary_history_only", history({ summaryOnly: true }), { uid: "user-7" });
  added("history_edit_only", history(), { uid: "user-5" });
  added("history_history_only", history({ beforeRevision: 2 }), { uid: "user-7" });
  added("history_admin", history({ beforeRevision: 2 }), { uid: "user-4" });
  added("history_permission_as_text", history(), { uid: "user-8" });
  added("history_login_only", history(), { uid: "user-2" });
  added("history_member_of_other_store", history({ uid: GIANG }));
  added("history_member_of_other_shop", history({ uid: DUNG }));
  added("history_member_missing", history({ uid: "uid-none" }));
  added("history_shop_as_text", history({ shopId: "101" }));
  added("history_shop_other", history({ shopId: OTHER_SHOP }));
  added("history_shop_missing", without(history(), "shopId"));
  added("history_shop_not_configured", history(), { shopId: null });
  added("history_access_before_shop", history({ shopId: OTHER_SHOP }), { uid: "user-2" });
  added("history_uid_blank", history({ uid: "" }));
  added("history_uid_with_slash", history({ uid: "a/b" }));
  added("history_warehouse_missing", without(history(), "warehouseId"));
  for (const [name, value] of [["zero", 0], ["fraction", 1.5], ["text", "3"], ["null", null], ["negative", -1]]) {
    added(`history_before_revision_${name}`, history({ beforeRevision: value }));
  }
  added("history_legacy_profile", history({ uid: BINH }), { base: "main" });
  added("history_imported_profile", history({ uid: CHI, summaryOnly: true }), { base: "main" });
  added("history_imported_blank_contact", history({ uid: CHI, summaryOnly: true }), {
    base: "main", set: { [memberPath(CHI)]: importedMember(CHI, { ...CHI_PROFILE, phone: "", fullName: "" }, { hkImportUnassigned: "true", hkImportedAt: null }) },
  });
  added("history_imported_without_flag", history({ uid: CHI, summaryOnly: true }), {
    base: "main", set: { [memberPath(CHI)]: without(importedMember(CHI, CHI_PROFILE), "hkImportUnassigned", "hkSnapshot", "hkImportedAt") },
  });
  added("history_revision_as_text", history({ summaryOnly: true }), broken((doc) => { doc.profileRevision = "3"; delete doc.remoteConfirmedRevision; delete doc.nickName; delete doc.syncLease; }));
  added("history_shop_stored_as_text", history({ summaryOnly: true }), broken((doc) => { doc.shopId = "101"; }));
  added("history_bad_schema", history(), broken((doc) => { doc.schemaVersion = 2; }));
  added("history_bad_uid", history(), broken((doc) => { doc.remoteUid = "uid-khac"; }));
  added("history_bad_gender", history(), broken((doc) => { doc.gender = "NAM"; }));
  added("history_bad_card", history(), broken((doc) => { delete doc.memberCode; }));
  added("history_blank_name", history(), broken((doc) => { doc.fullName = "  "; }));
  added("history_missing_created_by", history(), broken((doc) => { delete doc.createdBy; }));
}

function editCalls(add) {
  const added = (name, payload, options = {}) => add(name, "updateMemberProfileLocal", payload, options);
  const anDocument = (overrides) => ({ [memberPath(AN)]: member(AN, {}, overrides) });
  added("edit_name", edit({ fullName: "Nguyễn An Mới" }));
  added("edit_phone", edit({ phone: "0900 000 031" }));
  added("edit_everything", edit({
    fullName: "  Nguyễn An Hai ", phone: "(+84)900.000.031", nickName: " Hai ", gender: "FEMALE", birthDate: "1991-12-31", email: "An.Hai@Example.INVALID",
  }));
  added("edit_nickname_missing_uses_name", without(edit({ fullName: "Nguyễn An Mới" }), "nickName"));
  added("edit_nickname_null_uses_name", edit({ nickName: null }));
  added("edit_adds_birthday_and_email", edit({ birthDate: "2026-12-14", email: "moi@example.invalid" }), {
    set: { [memberPath(AN)]: member(AN, { birthDate: null, email: null }) },
  });
  added("edit_admin", edit({ fullName: "Nguyễn An Mới" }), { uid: "user-4" });
  added("edit_edit_only", edit({ fullName: "Nguyễn An Mới" }), { uid: "user-5" });
  added("edit_history_only", edit({ fullName: "Nguyễn An Mới" }), { uid: "user-7" });
  added("edit_permission_as_text", edit({ fullName: "Nguyễn An Mới" }), { uid: "user-8" });
  added("edit_login_only", edit({ fullName: "Nguyễn An Mới" }), { uid: "user-2" });
  added("edit_unknown_fields_kept", edit({ nickName: "An Mới" }), {
    set: anDocument({ ghiChu: "khách quen", hkSnapshot: { isEnabled: true, tien: 1.5 }, lastVisit: { $timestamp: "2026-12-01T03:04:05.678Z" } }),
  });

  // Trạng thái đồng bộ sau khi sửa.
  for (const status of ["PENDING", "SYNCING", "PARTIAL", "RETRY_WAIT", "UNKNOWN", "NEEDS_ACTION", "SUPERSEDED"]) {
    added(`edit_when_${status.toLowerCase()}`, edit({ nickName: "An Mới" }), { set: anDocument({ syncStatus: status }) });
  }
  added("edit_with_active_lease", edit({ nickName: "An Mới" }), {
    set: anDocument({ syncStatus: "SYNCING", syncLease: { token: "t", expiresAt: iso(NOW + MINUTE_MS) } }),
  });
  added("edit_when_status_missing", edit({ nickName: "An Mới" }), {
    set: { [memberPath(AN)]: without(member(AN), "syncStatus") },
  });
  added("edit_first_revision_adds_remote_differences", edit({ baseRevision: 0, nickName: "An Mới" }), {
    set: anDocument({
      profileRevision: 0, remoteConfirmedRevision: 0, syncStatus: "NEEDS_ACTION",
      remoteSnapshot: { ...AN_PROFILE, email: "khac@example.invalid", phone: "0900000099", nickName: "An Mới" },
    }),
  });
  added("edit_first_revision_same_as_local", edit({ baseRevision: 0 }), {
    set: anDocument({
      profileRevision: 0, remoteConfirmedRevision: 0, syncStatus: "NEEDS_ACTION", remoteSnapshot: { ...AN_PROFILE, email: null },
    }),
  });
  added("edit_first_revision_without_snapshot", edit({ baseRevision: 0, nickName: "An Mới" }), {
    set: { [memberPath(AN)]: without(member(AN, {}, { profileRevision: 0 }), "remoteSnapshot") },
  });

  // Gửi lại cùng mã thao tác: trả kết quả cũ, không ghi.
  const done = change(101, {
    revision: 4, baseRevision: 3, before: AN_PROFILE, after: { ...AN_PROFILE, fullName: "Nguyễn An Mới" }, changedFields: ["fullName"],
    status: "PENDING", profileStep: "PENDING", completedAt: null,
  });
  const afterDone = (overrides = {}, profile = {}) => ({
    [changePath(101)]: { ...done, ...overrides },
    [memberPath(AN)]: member(AN, { fullName: "Nguyễn An Mới", ...profile }, { profileRevision: 4, syncStatus: "PENDING", remoteSnapshot: AN_PROFILE }),
  });
  const again = edit({ fullName: "Nguyễn An Mới" });
  added("edit_repeat", again, { set: afterDone() });
  added("edit_repeat_after_newer_edit", again, {
    set: { ...afterDone(), [memberPath(AN)]: member(AN, { fullName: "Nguyễn An Ba" }, { profileRevision: 7, syncStatus: "SYNCED" }) },
  });
  added("edit_repeat_other_content", edit({ fullName: "Nội dung khác" }), { set: afterDone() });
  added("edit_repeat_other_base", edit({ fullName: "Nguyễn An Mới", baseRevision: 4 }), { set: afterDone() });
  added("edit_repeat_other_user", again, { set: afterDone(), uid: "user-5" });
  added("edit_repeat_other_device", again, { set: afterDone({ deviceId: DEVICE_OTHER }) });
  added("edit_repeat_other_member", again, { set: afterDone({ memberUid: GIANG }) });
  added("edit_repeat_without_after", again, { set: { ...afterDone(), [changePath(101)]: without(done, "after") } });

  // Hồ sơ không sửa được.
  added("edit_stale_revision", edit({ fullName: "Nguyễn An Mới", baseRevision: 2 }));
  added("edit_member_missing", edit({ uid: "uid-none" }));
  added("edit_member_of_other_store", edit({ uid: GIANG, baseRevision: 1 }));
  added("edit_member_of_other_shop", edit({ uid: DUNG }));
  added("edit_legacy_profile", edit({ uid: BINH, baseRevision: 0 }));
  added("edit_revision_null", edit({ baseRevision: 0 }), { set: anDocument({ profileRevision: null }) });
  added("edit_removes_email", edit({ email: "" }));
  added("edit_removes_birthday", edit({ birthDate: null }));
  added("edit_gender_other", edit({ gender: "OTHER" }));
  added("edit_gender_unknown", edit({ gender: "UNKNOWN" }));
  added("edit_nothing_changed", edit());
  added("edit_duplicate_phone", edit({ phone: "0900000012" }), {
    set: { [memberPath("uid-trung")]: legacyMember("uid-trung", { phone: "0900000012" }) },
  });
  added("edit_phone_used_at_other_store", edit({ phone: GIANG_PHONE }));
  added("edit_mid_missing", edit({ nickName: "An Mới" }), { set: { [memberPath(AN)]: without(member(AN), "mid") } });

  // Thay lần sửa đang kẹt ở đầu hàng đợi.
  const fix = (overrides = {}) => edit({
    operationId: op(107), baseRevision: 6, fullName: "Nguyễn An Ba", phone: "0900000022", resolveOperationId: op(4), ...overrides,
  });
  const stuck = (overrides = {}) => ({ ...STUCK, ...overrides });
  added("resolve_head", fix(), { set: stuck() });
  added("resolve_head_same_content", fix({ phone: "0900000021" }), { set: stuck() });
  added("resolve_lease_expired", fix(), {
    set: stuck({ [memberPath(AN)]: { ...STUCK[memberPath(AN)], syncLease: { token: "t", expiresAt: iso(NOW) } } }),
  });
  added("resolve_lease_active", fix(), {
    set: stuck({ [memberPath(AN)]: { ...STUCK[memberPath(AN)], syncLease: { token: "t", expiresAt: iso(NOW + 1) } } }),
  });
  added("resolve_not_the_head", fix({ resolveOperationId: op(5) }), { set: stuck() });
  added("resolve_head_still_waiting", fix(), { set: stuck({ [changePath(4)]: { ...STUCK[changePath(4)], status: "PENDING" } }) });
  added("resolve_queue_unknown", fix(), { set: stuck({ [changePath(5)]: { ...STUCK[changePath(5)], status: "UNKNOWN" } }) });
  added("resolve_queue_syncing", fix(), { set: stuck({ [changePath(6)]: { ...STUCK[changePath(6)], status: "SYNCING" } }) });
  added("resolve_step_in_flight", fix(), { set: stuck({ [changePath(4)]: { ...STUCK[changePath(4)], inFlightStep: "phone" } }) });
  added("resolve_step_null", fix(), { set: stuck({ [changePath(4)]: { ...STUCK[changePath(4)], inFlightStep: null } }) });
  added("resolve_empty_queue", fix({ baseRevision: 3 }));
  added("resolve_fields_missing", fix(), { set: stuck({ [changePath(5)]: without(STUCK[changePath(5)], "changedFields") }) });
  added("resolve_over_one_hundred", fix(), {
    set: stuck(Object.fromEntries(Array.from({ length: 98 }, (_, index) => [changePath(200 + index), {
      memberUid: AN, status: "PENDING", revision: 7 + index, operationId: op(200 + index), changedFields: [],
    }]))),
  });
  added("resolve_without_retry_permission", fix(), { set: stuck(), uid: "user-5" });
  for (const [name, value] of [["blank", ""], ["null", null], ["number", 4], ["short", "00000000"], ["newline", `${op(4)}\n`]]) {
    added(`resolve_id_${name}`, fix({ resolveOperationId: value }), { set: stuck() });
  }

  // Đầu vào và thứ tự kiểm.
  added("edit_input_before_shop", edit({ phone: "12", shopId: OTHER_SHOP }));
  added("edit_shop_before_access", edit({ shopId: OTHER_SHOP }), { uid: "user-2" });
  added("edit_shop_not_configured", edit(), { shopId: null });
  added("edit_birthday_tomorrow", edit({ birthDate: "2026-12-15" }));
  added("edit_warehouse_missing", without(edit(), "warehouseId"));
}

function retryCalls(add) {
  const added = (name, payload, options = {}) => add(name, "updateMemberProfileSyncRetry", payload, options);
  const withChange = (overrides, lease) => ({
    [changePath(4)]: { ...STUCK[changePath(4)], ...overrides },
    ...(lease === undefined ? {} : { [memberPath(AN)]: member(AN, {}, { syncLease: lease }) }),
  });
  for (const status of ["NEEDS_ACTION", "RETRY_WAIT", "PENDING", "PARTIAL", "SYNCING", "UNKNOWN", "SYNCED", "SUPERSEDED"]) {
    added(`retry_${status.toLowerCase()}`, retry(4), { set: withChange({ status }) });
  }
  added("retry_status_missing", retry(4), { set: { [changePath(4)]: without(STUCK[changePath(4)], "status") } });
  added("retry_lease_active", retry(4), { set: withChange({}, { token: "t", expiresAt: iso(NOW + 1) }) });
  added("retry_lease_expired", retry(4), { set: withChange({}, { token: "t", expiresAt: iso(NOW) }) });
  added("retry_lease_without_expiry", retry(4), { set: withChange({}, { token: "t" }) });
  added("retry_lease_expiry_number", retry(4), { set: withChange({}, { token: "t", expiresAt: NOW + MINUTE_MS }) });
  added("retry_synced_lease_active", retry(4), { set: withChange({ status: "SYNCED" }, { token: "t", expiresAt: iso(NOW + 1) }) });
  added("retry_profile_missing", retry(4), { set: { ...withChange({}), [memberPath(AN)]: null } });
  added("retry_change_missing", retry(99));
  added("retry_other_member", retry(4, { uid: GIANG }), { set: withChange({}) });
  added("retry_change_of_other_store", retry(4), { set: withChange({ warehouseId: OTHER_WAREHOUSE }) });
  added("retry_other_shop", retry(4, { shopId: OTHER_SHOP }), { set: withChange({}) });
  added("retry_shop_as_text", retry(4, { shopId: "101" }), { set: withChange({}) });
  added("retry_shop_not_configured", retry(4), { set: withChange({}), shopId: null });
  added("retry_admin", retry(4), { set: withChange({}), uid: "user-4" });
  added("retry_edit_only", retry(4), { set: withChange({}), uid: "user-5" });
  added("retry_permission_as_text", retry(4), { set: withChange({}), uid: "user-8" });
  added("retry_warehouse_missing", without(retry(4), "warehouseId"), { set: withChange({}) });
  added("retry_warehouse_missing_admin", without(retry(4), "warehouseId"), { set: withChange({}), uid: "user-4" });
  added("retry_warehouse_number", retry(4, { warehouseId: 1 }), { set: withChange({}) });
  for (const [name, value] of [["missing", undefined], ["number", 4], ["short", "123"], ["uppercase", op(4).replace("4000", "400A")]]) {
    added(`retry_id_${name}`, value === undefined ? without(retry(4), "operationId") : retry(4, { operationId: value }));
  }
}

function baseCalls() {
  const cases = [];
  const add = (...args) => cases.push(call(...args));
  frameCalls(add);
  searchCalls(add);
  lookupCalls(add);
  cardAndTicketCalls(add);
  storedValueCalls(add);
  historyCalls(add);
  editCalls(add);
  retryCalls(add);
  return cases;
}

/** Trạng thái thật do các lần gọi nối nhau để lại: tra số mới, sửa hồ sơ hai lần liền. */
async function buildStates(run) {
  BASES.looked_up = await run(call("setup_lookup", "lookupMember", phone(NEW_PHONE), {
    hk: [ok(byPhone()), ok(byPhone()), ok(byUid())],
  }));
  BASES.edited_once = await run(call("setup_first_edit", "updateMemberProfileLocal", chainEdit(1, 0, { fullName: "Trần Bé Hai" }), {
    base: "looked_up", now: NOW + MINUTE_MS,
  }));
  BASES.edited_twice = await run(call("setup_second_edit", "updateMemberProfileLocal", chainEdit(2, 1, { fullName: "Trần Bé Hai", phone: "0900000003" }), {
    base: "edited_once", now: NOW + 2 * MINUTE_MS,
  }));
}

function chainEdit(number, baseRevision, overrides = {}) {
  return scope({
    uid: NEW_UID, operationId: op(500 + number), baseRevision, fullName: "Trần Thị Bé", phone: NEW_PHONE, nickName: "Bé",
    gender: "FEMALE", birthDate: "1995-05-06", email: "be.tran@example.invalid", ...overrides,
  });
}

function derivedCalls() {
  const cases = [];
  const add = (name, action, payload, options = {}) => cases.push(call(name, action, payload, {
    base: "edited_twice", now: NOW + 3 * MINUTE_MS, ...options,
  }));
  add("chain_lookup_again", "lookupMember", phone("0900000003"), { hk: [ok(byUid())] });
  add("chain_lookup_old_phone", "lookupMember", phone(NEW_PHONE), { hk: [ok(byPhone()), ok(byPhone()), ok(byUid())] });
  add("chain_history", "fetchMemberProfileHistory", scope({ uid: NEW_UID }));
  add("chain_repeat_first_edit", "updateMemberProfileLocal", chainEdit(1, 0, { fullName: "Trần Bé Hai" }));
  add("chain_repeat_second_edit", "updateMemberProfileLocal", chainEdit(2, 1, { fullName: "Trần Bé Hai", phone: "0900000003" }));
  add("chain_stale_edit", "updateMemberProfileLocal", chainEdit(3, 1, { fullName: "Trần Bé Ba" }));
  add("chain_retry", "updateMemberProfileSyncRetry", scope({ uid: NEW_UID, operationId: op(501) }));
  add("chain_search", "searchMemberPhones", search("090000000"));
  const first = clone(BASES.edited_twice[changePath(501)]);
  add("chain_resolve_first", "updateMemberProfileLocal", chainEdit(4, 2, { fullName: "Trần Bé Tư", phone: "0900000003", resolveOperationId: op(501) }), {
    set: { [changePath(501)]: { ...first, status: "NEEDS_ACTION", lastError: "Từ chối", attemptCount: 1 } },
  });
  return cases;
}

// ---------- Bảng luật thuần ----------

function ruleCases() {
  const cases = (inputs, work) => inputs.map((input) => ({ input: toFixture(input), ...pure(() => work(input)) }));
  const bodies = [undefined, null, "", "abc", 5, [], {}];

  const lookupInput = cases([
    ...bodies,
    phone(NEW_PHONE), phone("+84900000001"), phone("84 (900) 000.001"), phone("0900 000 001﻿"), phone("0900​000001"),
    phone("1234567"), phone("12345678"), phone("123456789012345"), phone("1234567890123456"), phone("++84900000001"), phone("٠٩٠٠٠٠٠٠٠١"),
    phone("0900000001 ".padEnd(40, " ")), phone("0 9 0 0 0 0 0 0 0 1 ".padEnd(33, "1")), phone(""), phone("   "), phone(900000001), phone(null),
    phone(NEW_PHONE, { selectedUid: "a_B-9" }), phone(NEW_PHONE, { selectedUid: " uid-an " }), phone(NEW_PHONE, { selectedUid: "ü" }),
    phone(NEW_PHONE, { selectedUid: null }), phone(NEW_PHONE, { selectedUid: 5 }), phone(NEW_PHONE, { selectedUid: "u".repeat(128) }),
    phone(NEW_PHONE, { selectedUid: "u".repeat(129) }), phone(NEW_PHONE, { cardLookupKind: "SERIAL_NUMBER" }),
    card("CARD-1"), card("THẺ 1 🍿"), card("x".repeat(64)), card("x".repeat(65)), card("🍿".repeat(32)), card("🍿".repeat(33)), card(""), card(12),
    card("CARD-1", { cardLookupKind: "QR" }), card("CARD-1", { cardLookupKind: "" }), card("CARD-1", { selectedUid: "a/b" }),
    card("12345678901234567890", { cardLookupKind: "SERIAL_NUMBER" }), card("123456789012345678901", { cardLookupKind: "SERIAL_NUMBER" }),
    card(" 007 ", { cardLookupKind: "SERIAL_NUMBER" }), card("7\n8", { cardLookupKind: "SERIAL_NUMBER" }), card("", { cardLookupKind: "SERIAL_NUMBER" }),
    { ...card("CARD-1"), mode: "card" }, without(card("CARD-1"), "mode"),
    ...[0, -1, 1.5, "101", null, true, 1e21, [101]].map((shopId) => phone(NEW_PHONE, { shopId })),
    without(phone(NEW_PHONE), "shopId"),
    ...["", "  ", " wh ", "w".repeat(128), "w".repeat(129), null, 5].map((warehouseId) => phone(NEW_PHONE, { warehouseId })),
    // Thứ tự báo lỗi: uid đã chọn, rồi mã cửa hàng, điểm bán, số điện thoại.
    phone("x", { selectedUid: "a/b", shopId: 0, warehouseId: "" }), phone("x", { shopId: 0, warehouseId: "" }), phone("x", { warehouseId: "" }),
    card("", { shopId: 0 }),
  ], memberPolicy.validateMemberLookupInput);

  const scopeInput = cases([
    ...bodies, account(), account({ uid: "  a/b  " }), account({ uid: "" }), account({ uid: null }), account({ uid: "u".repeat(128) }),
    account({ uid: "u".repeat(129) }), account({ shopId: 0, uid: "" }), account({ warehouseId: "", uid: "" }), account({ extra: 1 }),
  ], memberPolicy.validateMemberRemoteScopeInput);

  const ticketInput = cases([
    ...bodies, ...[null, 1, 2, 3, "1", " 2 ", "0x3", true, [3], 0, 4, 1.5, "", "x", {}, false].map((category) => account({ category })),
    account({ category: 4, shopId: 0 }), without(account(), "uid"),
  ], memberPolicy.validateMemberPassTicketInput);

  const logInput = cases([
    ...bodies, ...["ALL", "all", 1, 2, 3, 4, 5, 6, 7, 8, "6", " 6 ", null, true, "", 0].map((storedCategory) => log({ storedCategory })),
    without(log(), "storedCategory"),
    ...["2026-12-01 00:00:00", " 2026-12-01 00:00:00 ", "2026-12-01T00:00:00", "2026-12-01", "2026-13-45 99:99:99", "", null, 5, "2026-12-01 00:00:00.000", "2026-12-01 00:00:00.0000", "٢٠٢٦-12-01 00:00:00"]
      .map((startTime) => log({ startTime })),
    log({ startTime: "2026-12-14 23:59:59" }), log({ startTime: "2026-12-15 00:00:00" }), log({ endTime: "x" }), log({ startTime: "x", endTime: "y" }),
    ...[1, 100000, 100001, 0, -1, 1.5, "1", null, true].map((page) => log({ page })),
    ...[1, 100, 101, 0, "20", null].map((limit) => log({ limit })),
    log({ page: 0, limit: 0, uid: "", shopId: 0 }), log({ page: 0, limit: 0 }),
  ], memberPolicy.validateMemberStoredValueHistoryInput);

  const editInput = cases([
    ...bodies, edit(), without(edit(), "nickName"), edit({ nickName: "  Hai  " }), edit({ nickName: " " }), edit({ nickName: 5 }), edit({ nickName: "n".repeat(120) }),
    edit({ nickName: "n".repeat(121) }), edit({ nickName: "🍿".repeat(60) }), edit({ nickName: "🍿".repeat(61) }),
    ...["", "a/b", null, 5, "u".repeat(128), "u".repeat(129), " uid "].map((uid) => edit({ uid })),
    ...[op(1).toUpperCase(), `${op(1)}\n`, op(1).slice(1), "g".repeat(36), "-".repeat(36), null, 5].map((operationId) => edit({ operationId })),
    ...[0, 5, -1, 1.5, "3", null, true].map((baseRevision) => edit({ baseRevision })),
    ...["  Tên  ", "", " ", null, 5, "t".repeat(120), "t".repeat(121)].map((fullName) => edit({ fullName })),
    ...["0900 000-0(0)1.", "123", "", null, "+", "+84900000001"].map((value) => edit({ phone: value })),
    ...["MALE", "FEMALE", "OTHER", "UNKNOWN", "male", "", null, ["MALE"], 1].map((gender) => edit({ gender })),
    ...["", null, "2000-02-29", "2001-02-29", "2026-12-14", "2026-12-15", "0000-01-01", "1990-1-2", "1990-01-02T00", " 1990-01-02 ", "1990-13-01", "0099-01-01", 19900102]
      .map((birthDate) => edit({ birthDate })),
    ...["", null, "A.B@Example.INVALID", " a@b.c ", "a@b", "a b@c.d", "a@@b.c", "a@b..c", "@b.c", "a@b.", `${"a".repeat(248)}@b.com`, `${"a".repeat(249)}@b.com`, 5, "İ@b.c", "ỄM@B.VN"]
      .map((email) => edit({ email })),
    edit({ memberCode: "!!" }), edit({ shopId: 0, fullName: "" }), edit({ warehouseId: "", fullName: "" }), edit({ fullName: "", phone: "", gender: "", birthDate: "x" }),
    edit({ phone: "x", gender: "" }), edit({ gender: "", birthDate: "x" }), edit({ birthDate: "x", email: "x" }), edit({ email: "x", nickName: "" }),
  ], profileEditPolicy.validateProfileEdit);

  const editable = cases([
    {}, AN_PROFILE, { fullName: "A" }, { fullName: "A", nickName: "" }, { fullName: "A", nickName: null }, { fullName: null, phone: null, gender: null },
    { fullName: "", nickName: undefined, birthDate: "", email: "" }, { ...AN_PROFILE, extra: 1 },
  ], profileEditPolicy.editableProfile);

  const changedFields = [
    [AN_PROFILE, AN_PROFILE], [AN_PROFILE, { ...AN_PROFILE, email: "x", fullName: "y" }], [AN_PROFILE, without(AN_PROFILE, "email")],
    [without(AN_PROFILE, "email"), { ...AN_PROFILE, email: null }], [{ ...AN_PROFILE, email: null }, { ...AN_PROFILE, email: "" }], [{}, AN_PROFILE],
  ].map(([before, after]) => ({ before, after, expected: profileEditPolicy.changedProfileFields(before, after) }));

  const balances = cases([
    undefined, null, [], "", "abc",
    [1, 2, 4, 5, 6].map((category, index) => ({ category, value: (index + 1) * 10 })),
    [101, 102, 104, 105, 106, 107].map((category, index) => ({ category, value: String(index + 0.5) })),
    [1001, 1002, 1004, 1006, 1099, 1100, 1000].map((category) => ({ category, value: category })),
    [{ category: 1, value: 5 }, { category: 101, value: 7 }, { category: "1001", value: 9 }],
    [{ category: 7, value: 1 }, { category: 3, value: 2 }, { category: 99, value: 3 }, { category: 100, value: 4 }, { category: 0, value: 5 }, { category: -1, value: 6 }, { category: 1.5, value: 7 }],
    [{ category: null, value: 5 }, { value: 5 }, { category: 1 }, { category: 1, value: "" }, { category: 1, value: "x" }, { category: "", value: 1 }, { category: 2, value: " 3 " }],
    [{ category: 1, value: 0.1 }, { category: 2, value: 0.2 }], [{ category: true, value: true }], [{ category: 1, value: -5 }],
    ["a", 5, true, {}], [null], {}, 5, true,
  ], memberMapper.mapMemberBalances);

  const lookup = [
    [byPhone(), { shopId: SHOP }], [byPhone(), {}], [byPhone(), { shopId: OTHER_SHOP }], [byUid(), { shopId: SHOP }], [byUid(), {}],
    [byUid({ memberCode: undefined }), { shopId: SHOP, memberCode: " CARD " }], [byUid({ memberCode: null }), { shopId: SHOP, memberCode: "CARD" }],
    [byUid({ memberCode: "" }), { shopId: SHOP, memberCode: "CARD" }], [byPhone({ items: null, uid: "u" }), { shopId: SHOP }],
    [byPhone({ items: "x", uid: "u" }), { shopId: SHOP }], [byPhone({ items: [] }), { shopId: SHOP }], [byPhone({ items: [null] }), { shopId: SHOP }],
    [byPhone({}, { shopId: "101" }), { shopId: SHOP }], [byPhone({}, { shopId: "0x65" }), { shopId: SHOP }], [byPhone({}, { uid: null }), { shopId: SHOP }],
    [byPhone({ uid: "uid-goc" }, { uid: null }), { shopId: SHOP }], [byPhone({ uid: "uid-goc" }, { uid: "" }), { shopId: SHOP }], [byUid({ uid: 5 }), { shopId: SHOP }],
    [byPhone({}, { storedValues: null, storedValue: [{ category: 1, value: 1 }] }), { shopId: SHOP }],
    [byPhone({ storedValues: [{ category: 1, value: 2 }] }, { storedValues: undefined }), { shopId: SHOP }],
    [byPhone({ storedValue: [{ category: 1, value: 3 }] }, { storedValues: undefined }), { shopId: SHOP }],
    [byPhone({}, { levelName: null }), { shopId: SHOP }], [byPhone({ levelName: "Vàng" }, { levelName: null }), { shopId: SHOP }], [byPhone({}, { shopName: 5 }), { shopId: SHOP }],
    ...["male", " M ", "1", 1, "NAM", "男", "female", "F", 2, "Nữ", "nu", "女", 3, "Không rõ", "UNKNOWN", "", null, undefined, 0, "x", true, [1], {}]
      .map((sex) => [byUid({ sex }), { shopId: SHOP }]),
    ...["1995-05-06 00:00:00", "1995", "", null, undefined, 5, ["1995"], true].map((birthday) => [byUid({ birthday }), { shopId: SHOP }]),
    ...[" A@B.C ", "", "  ", null, undefined, 5, ["a"]].map((email) => [byUid({ email }), { shopId: SHOP }]),
    ...[" Bé ", "", null, undefined, 5].map((nickName) => [byUid({ nickName }), { shopId: SHOP }]),
    [byUid({ realName: "  Bé ", levelName: " Bạc\n", phone: " 0900 ", mid: " m " }), { shopId: SHOP }],
    [byPhone({}, { shopName: " S ", levelName: " L " }), { shopId: SHOP }],
    // Số dư, hạng có ở cả tài khoản cửa hàng lẫn phần ngoài: tài khoản cửa hàng đứng trước, kể cả khi là chuỗi rỗng.
    [byPhone({}, { storedValue: [{ category: 1, value: 7 }] }), { shopId: SHOP }],
    [byPhone({ storedValues: [{ category: 1, value: 8 }], storedValue: [{ category: 1, value: 9 }] }), { shopId: SHOP }],
    [
      byPhone({ storedValues: [{ category: 1, value: 8 }], storedValue: [{ category: 1, value: 9 }] }, { storedValues: undefined }),
      { shopId: SHOP },
    ],
    [byPhone({ levelName: "Vàng" }, { levelName: "" }), { shopId: SHOP }],
    // `slice(0, 10)` đếm theo đơn vị UTF-16, cắt được giữa một biểu tượng.
    [byUid({ birthday: "🍿🍿🍿🍿🍿🍿" }), { shopId: SHOP }],
    [byUid({ birthday: "1995-05-0🍿" }), { shopId: SHOP }],
    [byUid({ phone: 900, realName: null }), { shopId: SHOP }], [{}, { shopId: SHOP }], [{ uid: "u" }, { shopId: SHOP }], [[], { shopId: SHOP }], ["u", { shopId: SHOP }],
    [true, { shopId: SHOP }],
  ].map(([data, context]) => ({
    data: toFixture(data), context: toFixture(context), ...pure(() => memberMapper.mapMemberLookup(data, context)),
  }));

  const storedValueRecords = cases([
    [], [logRow("2026-12-01 00:00:00")], [logRow(null, { businessTypeName: 5, remark: " x " })], [logRow(5, { flowType: "2", amount: "-3.5" })],
    [logRow("a", { flowType: 1.0 })], [logRow("a", { flowType: 0 })], [logRow("a", { flowType: true })], [logRow("a", { flowType: null })],
    [logRow("a", { businessType: undefined })], [logRow("a", { beforeAmount: "" })], [logRow("a", { amount: "x" })], [logRow("a", { afterAmount: null })],
    [logRow("a", { amount: -0.0 })], [logRow("a", { amount: "Infinity" })], [null], ["a"], [5],
  ], (records) => memberMapper.mapMemberStoredValueRecords(records, 6));

  const cards = cases([
    [], [{ memberCode: " A " }], [{ memberCode: "A", category: " 2 ", icCard: " ic ", remark: 5 }], [{ memberCode: "A", category: "x" }], [{ memberCode: "" }, { memberCode: 5 }, {}, "a", 5],
    [null], [undefined],
  ], memberMapper.mapMemberCards);

  const tickets = cases([
    [], [{ passticketId: " T " }], [{ passticketId: "T", passticketName: " Vé ", passticketCategory: "2", activeMode: 1, buyAmount: "3.5", enabledAmount: -1, buyTime: " b ", startTime: 5, endTime: "e" }],
    [{ passticketId: "" }, {}, { passticketId: 5 }], [null],
  ], memberMapper.mapMemberPassTickets);

  const stored = [
    ["u", undefined], ["u", null], ["u", []], ["u", "x"], ["u", {}],
    [AN, member(AN)], [BINH, BASES.main[memberPath(BINH)]], [CHI, BASES.main[memberPath(CHI)]], ["khac", member(AN)],
    [AN, member(AN, {}, { schemaVersion: "1" })], [AN, member(AN, {}, { remoteUid: "  " })], [AN, member(AN, {}, { shopId: " 101 " })],
    [AN, member(AN, {}, { shopId: 0 })], [AN, member(AN, {}, { shopId: "x" })], [AN, member(AN, {}, { mid: 5 })], [AN, member(AN, {}, { mid: "" })],
    [AN, member(AN, { phone: "" })], [AN, member(AN, { phone: "" }, { hkImportHash: "h" })], [AN, member(AN, { phone: null }, { hkImportHash: "h" })],
    [AN, member(AN, { fullName: " " }, { hkImportHash: "h" })], [AN, member(AN, {}, { gender: ["MALE"] })], [AN, member(AN, {}, { gender: null })],
    [AN, member(AN, {}, { birthDate: 5 })], [AN, member(AN, {}, { warehouseId: "" })], [AN, member(AN, {}, { updatedBy: " " })],
    [AN, member(AN, {}, { createdAt: 5 })], [AN, without(member(AN), "updatedAt")], [AN, without(member(AN), "lastRemoteSyncAt")],
    [AN, member(AN, {}, { profileRevision: "x", remoteConfirmedRevision: null, nickName: 5, syncStatus: 7 })],
    [AN, member(AN, {}, { profileRevision: null })], [AN, member(AN, {}, { hkImportHash: "h", hkSnapshot: 5, hkImportedAt: 7, hkImportUnassigned: "x" })],
    [AN, member(AN, {}, { hkImportHash: 5, hkSnapshot: {} })],
  ].map(([id, data]) => ({ id, data: toFixture(data), ...pure(() => memberRepository.parseStoredMemberProfile(id, data)) }));

  const endpoint = cases([
    "http://hk.jjl.invalid", "http://hk.jjl.invalid/", "http://hk.jjl.invalid:8099", "http://hk.jjl.invalid/openapi/action", "http://hk.jjl.invalid/openapi/action/",
    "http://hk.jjl.invalid/api//", "http://hk.jjl.invalid/api/openapi/action", "http://hk.jjl.invalid/api?x=1",
  ], hkApi.resolveHkApiEndpoint);

  const signature = [
    ["member_getmember_phone", { shopId: SHOP, phone: NEW_PHONE }, "10.11.8"], ["member_getmember_membercode", { memberCode: "THẺ \"1\"\\\n🍿" }, "10.11.8"],
    ["member_getmember_membercode", { memberCode: "AB\ud83c" }, "10.11.8"], ["member_getmember_serialnumber", { serialNumber: "007" }, "10.11.8"],
    ["member_getmember_uid", { uid: " <&>\u0007" }, "10.11.8"],
    ["member_getstored_log", { uid: AN, storedCategory: 6, startTime: "2026-12-01 00:00:00", endTime: "2026-12-14 23:59:59", page: 1, limit: 20 }, "10.11.8"],
    ["member_passticket_list", { uid: AN, category: 2 }, "11.7.1"], ["member_passticket_list", { uid: AN }, "11.7.1"],
  ].map(([action, body, version]) => ({ action, body, version, expected: hkSignature.generateHkApiRequest({ action, body, version }) }));

  // So chuỗi như `localeCompare` (sắp gợi ý theo số điện thoại, uid; sắp lịch sử theo giờ): mọi cặp của danh sách này.
  const texts = [
    ...Array.from({ length: 128 }, (_, code) => String.fromCharCode(code)).filter((character) => !/[b-ln-yB-LN-Y1-8]/.test(character)),
    "", "ab", "aB", "Ab", "AB", "a b", "a-b", "a_b", "a:b", "a1", "A1", "a10", "a2", "a\u0000b", "0900000001", "0900 000 001", "+84900000001", "0900000001a",
    "2026-12-01 00:00:00", "2026-12-01 10:00:00", "2026-12-01T00:00:00", "2026-12-1 9:00:00", "2026-12-01", NEW_UID, NEW_UID.toUpperCase(), "uid-an", "UID-AN", "uid_an", "uidan",
  ];
  const compare = texts.map((left) => texts.map((right) => {
    const order = left.localeCompare(right);
    return order < 0 ? "<" : order > 0 ? ">" : "=";
  }).join(""));

  return {
    lookup_input: lookupInput, scope_input: scopeInput, ticket_input: ticketInput, log_input: logInput, edit_input: editInput,
    editable_profile: editable, changed_fields: changedFields, balances, lookup, stored_value_records: storedValueRecords, cards, tickets,
    stored_profile: stored, endpoint, signature, locale_compare: { texts, order: compare },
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
  process.env.HK_API_BASE_URL = scenario.mock ? scenario.mockUrl : HK.baseUrl;
  if (scenario.shopId === null) delete process.env.HK_API_SHOP_ID;
  else process.env.HK_API_SHOP_ID = String(scenario.shopId);
  const script = typeof scenario.hk === "function" ? scenario.hk : null;
  Object.assign(record, { script, steps: script ? [] : [...scenario.hk], hk: [], problems: [] });
  timers.setTime(RealDate.parse(scenario.now));
  record.active = true;
  let expected;
  try {
    expected = await invoke(clone(scenario.data), scenario.uid);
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
  };
  return { entry, after, problems };
}

test("sinh bộ tình huống tra cứu thành viên và hồ sơ qua backend JJL", async (t) => {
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
  if (process.env.POS_MEMBER_SCENARIOS_DEBUG) {
    fs.writeFileSync(process.env.POS_MEMBER_SCENARIOS_DEBUG, `${calls.map((entry) => JSON.stringify({
      name: entry.name, expected: entry.expected.error ?? entry.expected.result, writes: Object.keys(entry.writes),
      hk: entry.hk.map((item) => `${JSON.parse(item.body).action}:${item.reply.kind}`),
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
  const actionsOf = (name) => byName[name].hk.map((item) => JSON.parse(item.body).action.replace("member_", ""));
  const bodyOf = (name, index) => JSON.parse(JSON.parse(byName[name].hk[index].body).body);
  const written = (name) => Object.keys(byName[name].writes);

  assert.deepEqual(actionsOf("setup_lookup"), ["getmember_phone", "getmember_phone", "getmember_uid"]);
  assert.equal(byName.setup_lookup.hk[0].url, `${HK.baseUrl}/openapi/action`);
  assert.equal(byName.setup_lookup.hk[0].timeout, 45_000);
  assert.equal(resultOf("setup_lookup").member.isEnabled, null);
  assert.deepEqual(resultOf("setup_lookup").member.balances, {
    principalVnd: 50000, bonus: 1500, totalAvailable: 51500, turns: 12, integral: 0, points: 3.5, other: { 107: 9 },
  });
  assert.deepEqual(written("setup_lookup"), [memberPath(NEW_UID)]);
  assert.equal(resultOf("search_ten_results").suggestions.length, 10);
  assert.deepEqual(resultOf("search_pending_and_same_phone").suggestions.map((item) => item.uid), [
    "reg-1", "b_1", "B-1", "b-2", "b1", "c8", "C9", "reg-3", "reg-4",
  ]);
  assert.deepEqual(actionsOf("lookup_phone_known"), ["getmember_uid"]);
  assert.deepEqual(written("lookup_phone_known"), []);
  assert.deepEqual(written("lookup_phone_known_fills_mid"), [memberPath(AN)]);
  assert.equal(resultOf("lookup_phone_known_keeps_local_edit").member.fullName, "Nguyễn An Mới");
  assert.equal(byName.lookup_phone_legacy_same.writes[memberPath(BINH)].syncStatus, "NEEDS_ACTION");
  assert.equal(byName.lookup_phone_imported.writes[memberPath(CHI)].warehouseId, WAREHOUSE);
  assert.equal(byName.lookup_phone_imported_assigned.writes[memberPath(CHI)].warehouseId, OTHER_WAREHOUSE);
  assert.deepEqual(errorOf("lookup_phone_not_found").details, { action: "member_getmember_phone", remoteCode: 1001 });
  assert.equal(errorOf("lookup_phone_not_found_code_null").status, "UNAVAILABLE");
  assert.equal(errorOf("lookup_phone_second_network").status, "INTERNAL");
  assert.equal(errorOf("lookup_phone_third_network").status, "UNAVAILABLE");
  assert.deepEqual(byName.lookup_phone_two_profiles.hk, []);
  assert.equal(bodyOf("lookup_selected_imported_phone_from_hk", 1).phone, "0900000099");
  assert.equal(bodyOf("lookup_card", 0).memberCode, "CARD-0001");
  assert.equal(bodyOf("lookup_card_serial", 0).serialNumber, "1234567890");
  assert.equal(resultOf("mock_lookup_phone_new").member.uid, "mock-member-account");
  assert.equal(errorOf("mock_lookup_card_serial").status, "DATA_LOSS");
  assert.equal(JSON.parse(byName.tickets_category_two.hk[0].body).version, "11.7.1");
  assert.equal("category" in bodyOf("tickets_all_categories", 0), false);
  assert.equal(byName.log_all.hk.length, 6);
  assert.deepEqual(byName.log_all_more_remote_pages.hk.slice(6).map((_, index) => {
    const body = bodyOf("log_all_more_remote_pages", index + 6);
    return [body.storedCategory, body.page, body.limit];
  }), [[1, 2, 100], [6, 2, 100]]);
  const farPage = resultOf("log_all_more_remote_pages").records;
  assert.equal(farPage.length, 44);
  assert.ok(farPage.some((row) => row.remark.startsWith("1-2-")) && farPage.some((row) => row.remark.startsWith("6-2-")));
  assert.deepEqual(byName.log_all_total_page_kinds.hk.slice(6).map((_, index) => bodyOf("log_all_total_page_kinds", index + 6).storedCategory), [1, 4, 5]);
  assert.equal(resultOf("log_all_skips_unavailable").totalRecord, 8);
  assert.deepEqual(resultOf("log_all_every_category_unavailable").records, []);
  assert.equal(errorOf("log_category_unavailable_alone").status, "FAILED_PRECONDITION");
  assert.equal(resultOf("history_first_page").changes.length, 40);
  assert.equal(resultOf("history_first_page").nextCursor, 6);
  assert.equal(resultOf("history_second_page").nextCursor, null);
  assert.equal(resultOf("history_exactly_forty").nextCursor, null);
  assert.equal(resultOf("history_forty_one").nextCursor, 2);
  assert.deepEqual(written("edit_phone"), [changePath(101), memberPath(AN)]);
  assert.deepEqual(byName.edit_phone.writes[changePath(101)].changedFields, ["phone"]);
  assert.equal(byName.edit_phone.writes[changePath(101)].profileStep, "DONE");
  assert.deepEqual(written("edit_repeat"), []);
  assert.equal(errorOf("edit_mid_missing").status, "INTERNAL");
  assert.equal(written("resolve_head").length, 5);
  assert.equal(byName.resolve_head.writes[changePath(5)].status, "SUPERSEDED");
  assert.equal(byName.retry_unknown.writes[changePath(4)].status, "UNKNOWN");
  assert.deepEqual(written("retry_synced"), []);
  assert.equal(resultOf("chain_history").changes.length, 2);
  assert.equal(byName.chain_resolve_first.writes[memberPath(NEW_UID)].profileRevision, 3);
  // Không tình huống nào gọi ra ngoài 鲸舰 giả; 鲸舰 chỉ bị gọi ở 4 thao tác; chỉ 2 collection bị ghi.
  const REMOTE = new Set(["lookupMember", "getMemberCards", "getMemberPassTickets", "getMemberStoredValueHistory"]);
  for (const entry of calls) {
    assert.ok(entry.hk.length === 0 || REMOTE.has(entry.data.action), entry.name);
    assert.ok(Object.keys(entry.writes).every((item) => /^pos_(members|member_profile_changes)\/[^/]+$/.test(item)), entry.name);
  }

  const output = {
    source: {
      jpos_commit: jposCommit(),
      generator: "functions/test/posMemberScenarios.emulator.js",
      generated_at: iso(NOW),
      tz: process.env.TZ,
    },
    hk: { base_url: HK.baseUrl, app_id: HK.appId, key: HK.key },
    bases: BASES,
    rules,
    calls,
  };
  if (process.env.POS_MEMBER_SCENARIOS_OUT) {
    fs.writeFileSync(process.env.POS_MEMBER_SCENARIOS_OUT, `${JSON.stringify(output, null, 1)}\n`, "utf8");
  }
});
