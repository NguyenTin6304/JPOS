/* eslint-disable @typescript-eslint/no-require-imports */
// JJL bước C, đợt 5, phần 5.3a: sinh bộ tình huống việc nền thành viên để backend JJL phát lại
// (jjl-data-sync, api/tests/fixtures/pos_member_job_scenarios.json). Chạy chính code JPOS đã build (lib/):
// - `synchronizeMemberProfile` (member/profileSyncWorker.ts): đẩy lần sửa hồ sơ sang 鲸舰, việc mà trigger
//   `onMemberProfileChange` và lịch `retryMemberProfileChanges` đều gọi;
// - `recoverMemberRegistration` (member/registrationRecoveryWorker.ts): hoàn tất đăng ký còn dở;
// - `processRegistration(id, true)`: lượt tự động gặp yêu cầu vừa chuyển chờ đối chiếu tay.
//
// Trên Firestore emulator, không bao giờ trên project thật. Khung như posOrderJobScenarios.emulator.js (phần 5.2):
// - 鲸舰 (HK): địa chỉ `.invalid`, mã ứng dụng và khóa giả; `fetch` giả trả lần lượt các phản hồi soạn sẵn.
// - Giờ đóng băng, chỉ tiến khi tình huống cho (`runs[].advance`, `nested.advance`). Mã lượt (`randomUUID` của
//   node:crypto) băm từ tên tình huống, ghi lại theo thứ tự dùng.
// - Một tình huống có thể chạy nhiều lượt liên tiếp (`runs`); sau mỗi lượt chụp các trường Firestore đã đổi.
// - Lúc gửi mỗi yêu cầu 鲸舰: chụp các trường Firestore đã đổi từ lần chụp trước. Rồi cho "bên khác" ghi (`during`), hay
//   chạy chen một lượt khác (`nested`), như lúc JPOS đang chờ câu trả lời.
//
//   npm run build && TZ=UTC FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 GCLOUD_PROJECT=demo-jjl-pos-member-jobs \
//     POS_MEMBER_JOB_SCENARIOS_OUT=<file> node --test test/posMemberJobScenarios.emulator.js
//
// Dữ liệu đều là dữ liệu giả: số điện thoại 09000000xx, email đuôi example.invalid.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const nodeCrypto = require("node:crypto");
const { execSync } = require("node:child_process");

const PROJECT = "demo-jjl-pos-member-jobs";
if (process.env.GCLOUD_PROJECT !== PROJECT || process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:8085") {
  throw new Error(`Chỉ chạy trên emulator 127.0.0.1:8085 với GCLOUD_PROJECT=${PROJECT}.`);
}
if (process.env.TZ !== "UTC") throw new Error("Chạy với TZ=UTC: Cloud Functions chạy giờ UTC.");
for (const name of ["HK_API_BASE_URL", "HK_API_APP_ID", "HK_API_KEY", "HK_API_VERSION", "HK_API_SHOP_ID", "SHADOW_BACKEND_URL"]) {
  if (process.env[name] !== undefined) throw new Error(`Bỏ biến ${name}: bộ sinh tự đặt khóa giả, không gọi 鲸舰 thật.`);
}

const WAREHOUSE = "wh-store-1";
const OTHER_WAREHOUSE = "wh-store-2";
const HK = { baseUrl: "http://hk.jjl.invalid:8099", appId: "jjl-hk-app-id-gia", key: "jjl-hk-key-gia" };
process.env.HK_API_BASE_URL = HK.baseUrl;
process.env.HK_API_APP_ID = HK.appId;
process.env.HK_API_KEY = HK.key;

const RealDate = Date;
const { FieldValue } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { db } = require("../lib/config/firebase");
const { synchronizeMemberProfile } = require("../lib/member/profileSyncWorker");
const { recoverMemberRegistration } = require("../lib/member/registrationRecoveryWorker");
const { processRegistration, registrationId } = require("../lib/services/memberRegistrationService");

const EMULATOR_DOCUMENTS =
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`;
const MINUTE_MS = 60_000;
// 10:00 ngày 30/12/2026 giờ Việt Nam.
const NOW = RealDate.UTC(2026, 11, 30, 3, 0, 0, 0);
const iso = (ms) => new RealDate(ms).toISOString();
const sha256 = (value) => nodeCrypto.createHash("sha256").update(value).digest("hex");
const clone = (value) => JSON.parse(JSON.stringify(value));
const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
function without(value, ...keys) {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

// ---------- Ghi lại một lần chạy ----------

const record = { active: false, seed: "", steps: [], hk: [], random: [], problems: [], last: {} };
const real = { fetch: globalThis.fetch, randomUUID: nodeCrypto.randomUUID };
let timers = null;
const advance = (ms) => timers.setTime(Date.now() + ms);

function uuidOf(hex) {
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// Khung gọi trực tiếp hàm bị thay: dòng 0 là "Error", 1 là callerFrame, 2 là hàm thay thế, 3 là nơi gọi.
const callerFrame = () => (new Error().stack ?? "").split("\n")[3] ?? "";
nodeCrypto.randomUUID = function randomUUID(...args) {
  if (record.active) {
    const stack = callerFrame();
    if (/[\\/](profileSyncWorker|memberRegistrationService)\.js:/.test(stack)) {
      const value = uuidOf(sha256(`lease:${record.seed}:${record.random.length + 1}`));
      record.random.push(value);
      return value;
    }
    if (/[\\/]lib[\\/]/.test(stack)) record.problems.push(`randomUUID lạ: ${stack.trim()}`);
  }
  return real.randomUUID(...args);
};

const signalTimeouts = new WeakMap();
AbortSignal.timeout = function timeout(ms) {
  const controller = new AbortController();
  signalTimeouts.set(controller.signal, { ms, controller });
  return controller.signal;
};

// 鲸舰 giả: phản hồi lấy lần lượt trong danh sách của tình huống. Lỗi ném ra ở đây bị code JPOS bắt, nên chỗ sai của bộ
// sinh ghi vào `problems`.
globalThis.fetch = async function fetch(input, init) {
  if (!record.active) return real.fetch(input, init);
  const url = String(input);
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
  step.seen = await changed();
  if (reply.during) {
    await applyDuring(reply.during);
    record.last = await dump();
  }
  if (reply.nested) {
    if (reply.nested.advance) advance(reply.nested.advance);
    step.nested = await runOnce(reply.nested);
    step.nested.seen = await changed();
  }
  if (reply.kind === "network") throw new TypeError("fetch failed");
  if (reply.kind === "timeout") {
    timeout.controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    throw init.signal.reason;
  }
  return new Response(reply.body, { status: reply.status, statusText: reply.statusText, headers: reply.headers });
};

/** Các trường đã đổi từ lần chụp trước, rồi chụp lại. */
async function changed() {
  const now = await dump();
  const fields = fieldChanges(record.last, now);
  record.last = now;
  return fields;
}

/** Một lượt việc nền: kết quả, hay lỗi mà Cloud Functions sẽ thấy (hàng đợi, lịch chạy lại). */
async function runOnce(run) {
  try {
    if (run.kind === "profile") await synchronizeMemberProfile(run.id);
    else if (run.kind === "registration") await recoverMemberRegistration.run({ data: { registrationId: run.id } });
    else if (run.kind === "process") await processRegistration(run.id, true);
    else throw new Error(`loại lạ ${run.kind}`);
    return { result: null };
  } catch (error) {
    return {
      error: {
        type: error?.constructor?.name ?? typeof error,
        message: String(error?.message ?? error),
        ...(error instanceof HttpsError ? { code: error.code, details: clone(error.details ?? null) } : {}),
      },
    };
  }
}

// ---------- Firestore của bộ tình huống ----------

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
  for (const [documentPath, data] of Object.entries(documents)) batch.set(db.doc(documentPath), data);
  await batch.commit();
}

/** Mọi tài liệu trên emulator, kể cả collection con, theo đường dẫn. */
async function dump() {
  const documents = {};
  const walk = async (collections) => {
    await Promise.all(collections.map(async (collection) => {
      const references = await collection.listDocuments();
      const snapshots = references.length > 0 ? await db.getAll(...references) : [];
      for (const snapshot of snapshots) if (snapshot.exists) documents[snapshot.ref.path] = clone(snapshot.data());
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
  for (const documentPath of Object.keys(before)) if (!(documentPath in after)) written[documentPath] = null;
  return written;
}

/** Trường đã đổi: tài liệu mới thì cả tài liệu, tài liệu bị xóa là null, trường bị xóa là {"$undefined": true}. */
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
    for (const key of Object.keys(old)) if (!(key in data)) fields[key] = { $undefined: true };
    if (Object.keys(fields).length > 0) written[documentPath] = fields;
  }
  for (const documentPath of Object.keys(before)) if (!(documentPath in after)) written[documentPath] = null;
  return written;
}

/** Một bên khác ghi Firestore lúc JPOS chờ 鲸舰: null là xóa tài liệu, trường {"$undefined": true} là xóa trường. */
async function applyDuring(during) {
  for (const [documentPath, fields] of Object.entries(during)) {
    if (fields === null) await db.doc(documentPath).delete();
    else {
      await db.doc(documentPath).update(Object.fromEntries(Object.entries(fields).map(([key, value]) => [
        key, value && typeof value === "object" && value.$undefined === true ? FieldValue.delete() : value,
      ])));
    }
  }
}

// ---------- 鲸舰 giả ----------

const reply = (status, body, statusText = "", headers = { "content-type": "application/json" }) =>
  ({ kind: "response", status, statusText, headers, body });
const NETWORK = { kind: "network" };
const TIMEOUT = { kind: "timeout" };
const HTTP_ERROR = reply(502, "Bad Gateway", "Bad Gateway");
const ok = (data, extra = {}) => reply(200, JSON.stringify({ success: true, msg: "", code: 0, data, desc: "", ...extra }), "OK");
const refused = (code, msg, extra = {}) =>
  reply(200, JSON.stringify({ success: false, msg, code, data: null, desc: "", ...extra }), "OK");
const raw = (body) => reply(200, JSON.stringify(body), "OK");

// ---------- Dữ liệu mẫu ----------

const SHOP = 101;
const OTHER_SHOP = 102;
const AN = "uid-an";
const SISTER = "uid-an-2";
const BINH = "uid-binh";
const MID = "mid-an";
const memberPath = (uid) => `pos_members/${uid}`;
const changePath = (id) => `pos_member_profile_changes/${id}`;
const lockPath = (key) => `pos_member_profile_locks/${sha256(key)}`;
const op = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

const BASE = {
  fullName: "Nguyễn Văn An", phone: "0900000011", nickName: "An", gender: "MALE", birthDate: "1990-01-02",
  email: "an@example.invalid",
};
const NEW_PHONE = "0900000021";
const NEW_NAME = "Nguyễn Văn Ân";
const FIELDS = ["fullName", "phone", "nickName", "gender", "birthDate", "email"];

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
const MAIN = {
  "users/user-1": user(),
  "users/user-2": user({ username: "viewer", email: "viewer@example.invalid", full_name: "Chỉ Đăng Nhập", employee_id: "E002" }),
  "users/user-3": user({ username: "other", email: "other@example.invalid", employee_id: "E003", workplace_facility_id: OTHER_WAREHOUSE }),
  "users/user-4": user({ username: "admin", email: "admin@example.invalid", employee_id: "E004" }),
  "users/user-9": user({ username: "locked", email: "locked@example.invalid", employee_id: "E009", status: "SUSPENDED" }),
  "roles/editor": { is_deleted: false, permissions: { "pos.login": true, "pos.members.edit": true } },
  "roles/viewer": { is_deleted: false, permissions: { "pos.login": true } },
  "roles/admin": { is_deleted: false, permissions: { "*": true } },
  "user_warehouse_roles/assign-1": assignment(),
  "user_warehouse_roles/assign-2": assignment({ user_id: "user-2", role_id: "viewer" }),
  "user_warehouse_roles/assign-3": assignment({ user_id: "user-3", warehouse_id: OTHER_WAREHOUSE }),
  "user_warehouse_roles/assign-4": assignment({ user_id: "user-4", role_id: "admin", warehouse_id: null }),
  "user_warehouse_roles/assign-9": assignment({ user_id: "user-9" }),
  [`warehouses/${WAREHOUSE}`]: {
    name: "Landmark Store", code: "LM81", type: "STORE", status: "ACTIVE", is_deleted: false, address: "Q1",
  },
  [`warehouses/${OTHER_WAREHOUSE}`]: { name: "Beta Store", code: "BT01", type: "STORE", status: "ACTIVE", is_deleted: false },
};
const BASES = { main: MAIN };

/** Hồ sơ đang có lần sửa chờ đẩy: thông tin mới ở ngoài, bản 鲸舰 đã xác minh ở `remoteSnapshot`. */
function member(uid, profile = {}, overrides = {}) {
  return {
    schemaVersion: 1, remoteUid: uid, mid: MID, memberCode: "CARD-AN-1", ...BASE, ...profile, shopId: SHOP,
    warehouseId: WAREHOUSE, createdBy: "user-1", updatedBy: "user-1", createdAt: "2026-11-01T03:00:00.000Z",
    updatedAt: "2026-12-30T02:59:00.000Z", lastRemoteSyncAt: "2026-11-01T03:00:00.000Z", profileRevision: 1,
    remoteConfirmedRevision: 0, remoteSnapshot: { ...BASE }, syncStatus: "PENDING", syncLease: null, ...overrides,
  };
}

/** Một lần sửa, đúng dạng `updateMemberProfileLocally` ghi. */
function change(number, before, edits, overrides = {}) {
  const after = { ...before, ...edits };
  const changedFields = FIELDS.filter((field) => before[field] !== after[field]);
  const at = iso(NOW - (60 - number) * 1000);
  return {
    operationId: op(number), memberUid: AN, memberMid: MID, warehouseId: WAREHOUSE, shopId: SHOP, deviceId: "device-1",
    revision: number, baseRevision: number - 1, before: { ...before }, after, changedFields, status: "PENDING",
    phoneStep: changedFields.includes("phone") ? "PENDING" : "DONE",
    profileStep: changedFields.some((field) => field !== "phone") ? "PENDING" : "DONE",
    attemptCount: 0, nextAttemptAt: at, lastError: null, createdBy: "user-1", createdByName: "Thu Ngân Một",
    createdAt: at, updatedAt: at, completedAt: null, ...overrides,
  };
}

/** Câu trả lời `member_getmember_uid` cho hồ sơ `profile` (thay trường bằng `overrides`). */
const dto = (profile = {}, overrides = {}) => {
  const value = { ...BASE, ...profile };
  return {
    uid: AN, mid: MID, memberCode: "CARD-AN-1", phone: value.phone, realName: value.fullName, nickName: value.nickName,
    sex: value.gender === "MALE" ? 1 : value.gender === "FEMALE" ? 2 : 3, birthday: value.birthDate ?? "",
    email: value.email ?? "", levelName: "Thường", storedValue: [], ...overrides,
  };
};
const read = (profile, overrides, extra) => ok(dto(profile, overrides), extra);
const phoneOk = (phone = NEW_PHONE, extra = {}) => ok({ newPhone: phone }, { msg: "Đổi số thành công", ...extra });
const infoOk = (extra = {}) => ok(true, { msg: "", desc: "Đã cập nhật", ...extra });

/** Tình huống đẩy hồ sơ. `changes`: các lần sửa đang có; `profile`: thông tin mới trên hồ sơ (mặc định của lần sửa cuối). */
function sync(name, changeList, hk, options = {}) {
  const last = changeList[changeList.length - 1];
  const uid = options.uid ?? AN;
  const profile = member(uid, last?.after, { profileRevision: last?.revision ?? 0, ...(options.member ?? {}) });
  return {
    name, base: "main",
    set: {
      ...(options.noMember ? {} : { [memberPath(uid)]: without(profile, ...(options.dropMember ?? [])) }),
      ...Object.fromEntries(changeList.map((item) => [changePath(item.operationId), item])),
      ...(options.set ?? {}),
    },
    shopId: options.shopId === undefined ? SHOP : options.shopId,
    runs: (options.runs ?? [{}]).map((run) => ({ kind: "profile", id: uid, advance: 0, ...run })),
    hk,
  };
}

const PHONE = { phone: NEW_PHONE };
const NAME = { fullName: NEW_NAME };
const BOTH = { ...PHONE, ...NAME };
const one = (edits, overrides) => [change(1, BASE, edits, overrides)];
const held = (token = "luot-khac", minutes = 2) => ({ token, expiresAt: iso(NOW + minutes * MINUTE_MS) });
const phoneDone = [read(), phoneOk(), read(PHONE), read(PHONE)];
const nameDone = [read(), infoOk(), read(NAME), read(NAME)];
const bothDone = [read(), phoneOk(), read(PHONE), infoOk(), read(BOTH), read(BOTH)];

// ---------- Đẩy hồ sơ ----------

function successCases(add) {
  add(sync("phone_only", one(PHONE), phoneDone));
  add(sync("name_only", one(NAME), nameDone));
  add(sync("phone_and_name", one(BOTH), bothDone));
  add(sync("phone_already_there", one(PHONE), [read(PHONE), read(PHONE)]));
  add(sync("name_already_there", one(NAME), [read(NAME), read(NAME)]));
  add(sync("both_already_there", one(BOTH), [read(BOTH), read(BOTH)]));
  for (const [name, edits] of Object.entries({
    nickname: { nickName: "Bé An" }, gender: { gender: "FEMALE" }, birth_date: { birthDate: "1991-03-04" },
    email: { email: "moi@example.invalid" }, all_info: { ...NAME, nickName: "Ân", gender: "FEMALE", birthDate: "1991-03-04", email: "moi@example.invalid" },
  })) add(sync(`only_${name}`, one(edits), [read(), infoOk(), read(edits), read(edits)]));
  const bare = { ...BASE, birthDate: null, email: null };
  const bareNew = { ...bare, ...NAME };
  add(sync("without_birthday_email", [change(1, bare, NAME)], [read(bare), infoOk(), read(bareNew), read(bareNew)], {
    member: { remoteSnapshot: bare },
  }));
  add(sync("first_birthday_email", [change(1, bare, { birthDate: "1991-03-04", email: "moi@example.invalid" })],
    [read(bare), infoOk(), read({ birthDate: "1991-03-04", email: "moi@example.invalid" }), read({ birthDate: "1991-03-04", email: "moi@example.invalid" })],
    { member: { remoteSnapshot: bare } }));
  add(sync("mid_null", one(NAME, { memberMid: null }), nameDone, { member: { mid: null } }));
  add(sync("mid_blank", one(NAME, { memberMid: "" }), nameDone, { member: { mid: "" } }));
  add(sync("mid_missing", one(PHONE), phoneDone, { dropMember: ["mid"] }));
  add(sync("no_remote_snapshot", one(PHONE), phoneDone, { dropMember: ["remoteSnapshot"] }));
  add(sync("remote_snapshot_null", one(PHONE), phoneDone, { member: { remoteSnapshot: null } }));
  // Lần sửa thay lần kẹt: bản 鲸舰 đang có là chuẩn, dù khác bản đã xác minh.
  const elsewhere = { phone: "0900000099" };
  add(sync("resolving_edit", one(PHONE, { resolvesOperationId: op(9) }),
    [read(elsewhere), phoneOk(), read(PHONE), read(PHONE)]));
  add(sync("hk_success_text", one(PHONE), [read({}, {}, { success: "true" }), phoneOk(NEW_PHONE, { success: 1 }), read(PHONE), read(PHONE)]));
  add(sync("hk_birthday_with_time", one(NAME), [
    read({}, { birthday: "1990-01-02 00:00:00" }), infoOk(), read(NAME, { birthday: "1990-01-02 00:00:00" }), read(NAME),
  ]));
  add(sync("hk_email_upper", one(NAME), [read({}, { email: " AN@Example.invalid " }), infoOk(), read(NAME), read(NAME)]));
  add(sync("admin_edit", one(PHONE, { createdBy: "user-4" }), phoneDone));
  add(sync("nickname_missing_at_hk", [change(1, { ...BASE, nickName: BASE.fullName }, PHONE)],
    [ok(without(dto(), "nickName")), phoneOk(), ok(without(dto(PHONE), "nickName")), ok(without(dto(PHONE), "nickName"))],
    { member: { remoteSnapshot: { ...BASE, nickName: BASE.fullName } } }));
  add(sync("nickname_blank_at_hk", one({ email: "moi@example.invalid" }), [
    read({ nickName: "" }), infoOk(), read({ nickName: "", email: "moi@example.invalid" }), read({ nickName: "", email: "moi@example.invalid" }),
  ]));
  add(sync("nickname_blank_filled_by_hk", one({ email: "moi@example.invalid" }), [
    read({ nickName: "" }), infoOk(), read({ nickName: BASE.fullName, email: "moi@example.invalid" }),
  ]));
  add(sync("changed_field_kept_by_other_edit", one(NAME), [
    read({ email: "ngoai@example.invalid" }), infoOk(), read({ ...NAME, email: "ngoai@example.invalid" }), read({ ...NAME, email: "ngoai@example.invalid" }),
  ]));
  add(sync("items_of_the_shop", one(PHONE), [
    read({}, { items: [{ shopId: OTHER_SHOP, uid: "uid-khac" }, { shopId: "101", uid: AN }] }), phoneOk(), read(PHONE), read(PHONE),
  ]));
}

function readFailureCases(add) {
  const replies = {
    network: NETWORK, timeout: TIMEOUT, http_error: HTTP_ERROR, null: reply(200, "null", "OK"),
    refused: refused(1001, "Không có thành viên"), refused_with_data: refused(1001, "Lỗi", { data: dto() }),
    data_null: ok(null), data_text: ok("uid-an"), other_uid: read({}, { uid: "uid-khac" }), uid_number: read({}, { uid: 5 }),
    uid_missing: ok(without(dto(), "uid")), birthday_number: read({}, { birthday: 19900102 }), email_number: read({}, { email: 7 }),
    items_other_shop: read({}, { items: [{ shopId: OTHER_SHOP, uid: AN }] }),
  };
  for (const [name, answer] of Object.entries(replies)) add(sync(`read_${name}`, one(PHONE), [answer]));
  add(sync("read_network_name_only", one(NAME), [NETWORK]));
  add(sync("read_network_both", one(BOTH), [NETWORK]));
  add(sync("final_read_network", one(PHONE), [read(), phoneOk(), read(PHONE), NETWORK]));
  add(sync("final_read_network_both", one(BOTH), [...bothDone.slice(0, 5), NETWORK]));
  add(sync("final_read_refused", one(NAME), [read(), infoOk(), read(NAME), refused(1, "Lỗi")]));
  add(sync("final_read_changed", one(PHONE), [read(), phoneOk(), read(PHONE), read()]));
  add(sync("final_read_other_field", one(PHONE), [read(), phoneOk(), read(PHONE), read({ ...PHONE, nickName: "Khác" })]));
}

function phoneCases(add) {
  const refusals = {
    plain: refused(3001, "Không được đổi"), taken: refused(3002, "Số điện thoại bị trùng"),
    taken_upper: refused(3002, "SỐ BỊ TRÙNG"), occupied: refused(3002, "Phone Occupied"), duplicate: refused(3002, "", { desc: "DUPLICATE phone" }),
    chinese: refused(3002, "手机号已占用"), desc_hidden_by_msg: refused(3002, "Lỗi", { desc: "trùng" }), msg_number: refused(3002, 42),
    no_words: refused(3003, "", { desc: "" }), msg_null: refused(3003, null, { desc: null }), code_text: refused("E1", "Lỗi"),
    success_missing: raw({ code: 5, msg: "Lỗi" }),
  };
  for (const [name, answer] of Object.entries(refusals)) add(sync(`phone_refused_${name}`, one(PHONE), [read(), answer]));
  // Câu trả lời thiếu `code`: nhật ký lượt có undefined, Firestore không nhận, nên lượt ném lỗi và khóa còn giữ.
  add(sync("phone_refused_code_missing", one(PHONE), [read(), raw({ success: false, msg: "Lỗi" })], { runs: [{}, { advance: MINUTE_MS }] }));
  add(sync("phone_ok_code_missing", one(PHONE), [read(), raw({ success: true, data: {} }), read(PHONE), read(PHONE), read(PHONE), read(PHONE)], {
    runs: [{}, { advance: 5 * MINUTE_MS }],
  }));
  for (const [name, answer] of Object.entries({ network: NETWORK, timeout: TIMEOUT, http_error: HTTP_ERROR, null: reply(200, "null", "OK"), html: reply(200, "<html>", "OK") })) {
    add(sync(`phone_send_${name}`, one(PHONE), [read(), answer]));
  }
  add(sync("phone_send_network_both", one(BOTH), [read(), NETWORK]));
  add(sync("phone_verify_network", one(PHONE), [read(), phoneOk(), NETWORK]));
  add(sync("phone_verify_refused", one(PHONE), [read(), phoneOk(), refused(1, "Lỗi")]));
  add(sync("phone_verify_old", one(PHONE), [read(), phoneOk(), read()]));
  add(sync("phone_verify_old_both", one(BOTH), [read(), phoneOk(), read()]));
}

function infoCases(add) {
  const answers = {
    refused: refused(4001, "Không được sửa"), data_false: ok(false), data_missing: raw({ success: true, code: 0 }), data_text: ok("true"),
    data_one: ok(1),
  };
  for (const [name, answer] of Object.entries(answers)) add(sync(`info_${name}`, one(NAME), [read(), answer]));
  add(sync("info_refused_after_phone", one(BOTH), [read(), phoneOk(), read(PHONE), refused(4001, "Không được sửa")]));
  for (const [name, answer] of Object.entries({ network: NETWORK, timeout: TIMEOUT, http_error: HTTP_ERROR })) {
    add(sync(`info_send_${name}`, one(NAME), [read(), answer]));
  }
  add(sync("info_send_network_after_phone", one(BOTH), [read(), phoneOk(), read(PHONE), NETWORK]));
  add(sync("info_verify_network", one(NAME), [read(), infoOk(), NETWORK]));
  add(sync("info_verify_old", one(NAME), [read(), infoOk(), read()]));
  add(sync("info_verify_gender_lost", one(NAME), [read(), infoOk(), read(NAME, { sex: "" })]));
  add(sync("info_verify_email_lost", one(NAME), [read(), infoOk(), read({ ...NAME, email: null })]));
  add(sync("info_verify_birthday_lost", one(NAME), [read(), infoOk(), read({ ...NAME, birthDate: null })]));
  add(sync("info_verify_phone_other", one(NAME), [read(), infoOk(), read({ ...NAME, ...PHONE }), read({ ...NAME, ...PHONE })]));
  add(sync("gender_unknown_name_only", one(NAME), [read({}, { sex: "" })], { member: { remoteSnapshot: { ...BASE, gender: "UNKNOWN" } } }));
  add(sync("gender_other_name_only", one(NAME), [read({}, { sex: 9 })]));
  add(sync("gender_unknown_after_phone", one(BOTH), [read({}, { sex: "" }), phoneOk(), read(PHONE, { sex: "" })]));
  const unknown = { ...BASE, gender: "UNKNOWN" };
  add(sync("gender_unknown_now_chosen", [change(1, unknown, { gender: "MALE" })], [read({}, { sex: "" }), infoOk(), read(), read()], {
    member: { remoteSnapshot: unknown },
  }));
}

function conflictCases(add) {
  add(sync("conflict_phone", one(PHONE), [read({ phone: "0900000099" })]));
  add(sync("conflict_name", one(NAME), [read({ fullName: "Người Khác" })]));
  add(sync("conflict_one_of_two", one(BOTH), [read({ ...PHONE, fullName: "Người Khác" })]));
  add(sync("conflict_against_before", one(NAME), [read({ fullName: "Người Khác" })], { dropMember: ["remoteSnapshot"] }));
  add(sync("conflict_snapshot_newer_than_before", one(NAME), [read({ fullName: "Đã Xác Minh" }), infoOk(), read(NAME), read(NAME)], {
    member: { remoteSnapshot: { ...BASE, fullName: "Đã Xác Minh" } },
  }));
}

function accessCases(add) {
  for (const [name, uid] of Object.entries({ no_permission: "user-2", other_store: "user-3", suspended: "user-9", missing: "user-none" })) {
    add(sync(`access_${name}`, one(PHONE, { createdBy: uid }), []));
  }
  add(sync("access_change_of_other_store", one(PHONE, { warehouseId: OTHER_WAREHOUSE }), []));
  add(sync("shop_other", one(PHONE, { shopId: OTHER_SHOP }), []));
  add(sync("shop_text", one(PHONE, { shopId: "101" }), []));
  add(sync("shop_not_configured", one(PHONE), [], { shopId: null }));
}

function attemptCases(add) {
  for (const count of [1, 2, 3, 4, 7]) {
    add(sync(`retry_${count}_read_network`, one(PHONE, { status: "RETRY_WAIT", attemptCount: count, lastError: "cũ" }), [NETWORK]));
  }
  add(sync("retry_4_partial_network", one(BOTH, { status: "PARTIAL", phoneStep: "DONE", attemptCount: 4 }), [NETWORK]));
  add(sync("retry_4_send_network", one(PHONE, { status: "RETRY_WAIT", attemptCount: 4 }), [read(), NETWORK]));
  add(sync("retry_4_success", one(PHONE, { status: "RETRY_WAIT", attemptCount: 4, lastError: "cũ" }), phoneDone));
  add(sync("partial_continues", one(BOTH, { status: "PARTIAL", phoneStep: "DONE", attemptCount: 1 }),
    [read(PHONE), infoOk(), read(BOTH), read(BOTH)]));
  add(sync("partial_phone_reverted", one(BOTH, { status: "PARTIAL", phoneStep: "DONE", attemptCount: 1 }),
    [read(), infoOk(), read(NAME), read(NAME)]));
  add(sync("network_then_early_then_success", one(PHONE), [NETWORK, ...phoneDone], {
    runs: [{}, { advance: MINUTE_MS }, { advance: MINUTE_MS }],
  }));
}

function uncertainCases(add) {
  const inFlight = (step, extra = {}) => ({ status: "UNKNOWN", inFlightStep: step, attemptCount: 1, lastError: "cũ", ...extra });
  add(sync("unknown_phone_arrived", one(PHONE, inFlight("phone")), [read(PHONE), read(PHONE)]));
  add(sync("unknown_phone_not_arrived", one(PHONE, inFlight("phone")), [read()]));
  add(sync("unknown_phone_arrived_then_info", one(BOTH, inFlight("phone")), [read(PHONE), infoOk(), read(BOTH), read(BOTH)]));
  add(sync("unknown_info_arrived", one(NAME, inFlight("profile")), [read(NAME), read(NAME)]));
  add(sync("unknown_info_not_arrived", one(NAME, inFlight("profile")), [read()]));
  add(sync("unknown_info_half_arrived", one({ ...NAME, nickName: "Ân" }, inFlight("profile")), [read(NAME)]));
  add(sync("unknown_info_arrived_phone_reverted", one(BOTH, inFlight("profile", { phoneStep: "DONE" })), [read(NAME), read(NAME)]));
  add(sync("unknown_without_step", one(PHONE, { status: "UNKNOWN", attemptCount: 1 }), phoneDone));
  add(sync("unknown_step_null", one(PHONE, inFlight(null)), phoneDone));
  add(sync("unknown_read_network", one(PHONE, inFlight("phone")), [NETWORK]));
  add(sync("unknown_many_attempts", one(PHONE, inFlight("phone", { attemptCount: 9 })), [read()]));
  add(sync("unknown_conflict", one(PHONE, inFlight("phone")), [read({ phone: "0900000099" })]));
  add(sync("unknown_step_odd", one(PHONE, inFlight("khac")), [read(PHONE)]));
  add(sync("unknown_wrong_access", one(PHONE, inFlight("phone", { createdBy: "user-2" })), []));
  add(sync("syncing_expired_in_flight", one(PHONE, inFlight("phone", { status: "SYNCING" })), [read()], {
    member: { syncStatus: "SYNCING", syncLease: held("cu", -1) },
  }));
  add(sync("syncing_expired_not_sent", one(PHONE, { status: "SYNCING", attemptCount: 1 }), phoneDone, {
    member: { syncStatus: "SYNCING", syncLease: held("cu", -1) },
  }));
  add(sync("unknown_then_arrived_after_30_minutes", one(PHONE), [read(), TIMEOUT, read(PHONE), read(PHONE)], {
    runs: [{}, { advance: 29 * MINUTE_MS }, { advance: MINUTE_MS }],
  }));
}

function queueCases(add) {
  const second = change(2, { ...BASE, ...PHONE }, NAME);
  const third = change(3, { ...BASE, ...BOTH }, { nickName: "Ân" });
  const all = { ...BOTH, nickName: "Ân" };
  add(sync("two_edits", [...one(PHONE), second], [...phoneDone, read(PHONE), infoOk(), read(BOTH), read(BOTH)], { runs: [{}, {}, {}] }));
  add(sync("three_edits", [...one(PHONE), second, third], [
    ...phoneDone, read(PHONE), infoOk(), read(BOTH), read(BOTH), read(BOTH), infoOk(), read(all), read(all),
  ], { runs: [{}, {}, {}, {}] }));
  add(sync("first_edit_only", [...one(PHONE), second], phoneDone));
  // Mã tài liệu xếp ngược với số bản: phải theo số bản.
  add(sync("order_by_revision_not_id", [change(1, BASE, PHONE, { operationId: op(900) }), change(2, { ...BASE, ...PHONE }, NAME, { operationId: op(100) })], phoneDone));
  add(sync("revision_ten_after_nine", [change(10, { ...BASE, ...PHONE }, NAME), change(9, BASE, PHONE)], phoneDone, { member: { profileRevision: 10 } }));
  add(sync("head_needs_action", [...one(PHONE, { status: "NEEDS_ACTION", attemptCount: 2 }), second, third], [], { runs: [{}, { advance: MINUTE_MS }] }));
  add(sync("head_needs_action_alone", one(PHONE, { status: "NEEDS_ACTION" }), []));
  add(sync("head_waits_followers", [...one(PHONE, { status: "RETRY_WAIT", nextAttemptAt: iso(NOW + 4 * MINUTE_MS) }), second, third], []));
  add(sync("head_unknown_waits", [...one(PHONE, { status: "UNKNOWN", nextAttemptAt: iso(NOW + 9 * MINUTE_MS) }), second], []));
  add(sync("head_due_exactly_now", one(PHONE, { status: "RETRY_WAIT", nextAttemptAt: iso(NOW) }), phoneDone));
  add(sync("followers_mixed_states", [
    ...one(PHONE, { status: "NEEDS_ACTION" }), { ...second, status: "RETRY_WAIT" }, { ...third, status: "NEEDS_ACTION" },
    change(4, BASE, NAME, { status: "UNKNOWN" }), change(5, BASE, NAME, { status: "PARTIAL" }), change(6, BASE, NAME, { status: "SYNCING" }),
    change(7, BASE, NAME, { status: "SYNCED" }), change(8, BASE, NAME, { status: "SUPERSEDED" }),
  ], []));
  // 45 lần đứng sau, mã tài liệu xếp ngược số bản: truy vấn của JPOS lấy 40 lần theo mã.
  const many = Array.from({ length: 45 }, (_, index) => change(index + 2, BASE, NAME, { operationId: op(500 - index) }));
  add(sync("followers_over_forty", [...one(PHONE, { status: "NEEDS_ACTION", operationId: op(1) }), ...many], []));
  add(sync("followers_over_forty_head_counted", [
    ...one(PHONE, { status: "RETRY_WAIT", nextAttemptAt: iso(NOW + 4 * MINUTE_MS), operationId: op(1) }), ...many,
  ], []));
  add(sync("queue_done", [...one(PHONE, { status: "SYNCED" }), { ...second, status: "SUPERSEDED" }], []));
  add(sync("queue_empty", [], []));
  add(sync("no_profile", one(PHONE), [], { noMember: true }));
  add(sync("other_member_untouched", one(PHONE), phoneDone, {
    set: { [memberPath(BINH)]: member(BINH, {}, { mid: "mid-binh" }), [changePath(op(50))]: change(50, BASE, NAME, { memberUid: BINH, revision: 0 }) },
  }));
  add(sync("retried_after_needs_action", [...one(PHONE, { status: "PENDING", attemptCount: 5, lastError: null }), second], [NETWORK]));
}

function lockCases(add) {
  add(sync("lease_active", one(PHONE), [], { member: { syncLease: held() } }));
  add(sync("lease_expired", one(PHONE), phoneDone, { member: { syncLease: held("cu", -1) } }));
  add(sync("lease_ends_now", one(PHONE), phoneDone, { member: { syncLease: held("cu", 0) } }));
  add(sync("lease_missing", one(PHONE), phoneDone, { dropMember: ["syncLease"] }));
  add(sync("person_lock_active", one(PHONE), [], { set: { [lockPath(MID)]: held() } }));
  add(sync("person_lock_expired", one(PHONE), phoneDone, { set: { [lockPath(MID)]: held("cu", -1) } }));
  add(sync("person_lock_released", one(PHONE), phoneDone, { set: { [lockPath(MID)]: { token: null, expiresAt: iso(NOW - MINUTE_MS) } } }));
  add(sync("person_lock_released_in_the_future", one(PHONE), [], { set: { [lockPath(MID)]: { token: null, expiresAt: iso(NOW + MINUTE_MS) } } }));
  add(sync("person_lock_by_uid_ignored_with_mid", one(PHONE), phoneDone, { set: { [lockPath(AN)]: held() } }));
  add(sync("person_lock_by_uid_without_mid", one(PHONE), [], { member: { mid: null }, set: { [lockPath(AN)]: held() } }));
  // Hai tài khoản chung mã hội viên: tài khoản thứ hai chờ tài khoản thứ nhất xong.
  const sister = {
    [memberPath(SISTER)]: member(SISTER, PHONE), [changePath(op(40))]: change(40, BASE, PHONE, { memberUid: SISTER, revision: 1 }),
  };
  const sisterRead = (profile) => read(profile, { uid: SISTER });
  add(sync("two_accounts_of_one_person", one(PHONE), [
    read(), { ...phoneOk(), nested: { kind: "profile", id: SISTER } }, read(PHONE), read(PHONE),
    sisterRead(PHONE), sisterRead(PHONE),
  ], { set: sister, runs: [{}, { id: SISTER }] }));
}

function interleavingCases(add) {
  const taken = { [memberPath(AN)]: { syncLease: held("luot-khac", 4) } };
  const takenLock = { [lockPath(MID)]: held("luot-khac", 4) };
  const second = change(2, { ...BASE, ...PHONE }, NAME);
  const editedAgain = { [memberPath(AN)]: { ...NAME, profileRevision: 2, updatedAt: iso(NOW) } };
  add(sync("edited_again_while_pushing", one(PHONE), [read(), { ...phoneOk(), during: editedAgain }, read(PHONE), read(PHONE)]));
  add(sync("edited_again_then_failed", one(PHONE), [read(), { ...refused(1, "Lỗi"), during: editedAgain }]));
  add(sync("edited_again_with_its_change", [...one(PHONE)], [
    read(), { ...phoneOk(), nested: { kind: "profile", id: AN } }, read(PHONE), read(PHONE),
  ]));
  add(sync("lease_taken_during_first_read", one(PHONE), [{ ...read(), during: taken }]));
  add(sync("lease_taken_during_phone", one(PHONE), [read(), { ...phoneOk(), during: taken }, read(PHONE)]));
  add(sync("lease_taken_during_phone_refused", one(PHONE), [read(), { ...refused(1, "Lỗi"), during: taken }]));
  add(sync("lease_taken_during_final_read", one(PHONE), [read(), phoneOk(), read(PHONE), { ...read(PHONE), during: taken }]));
  add(sync("person_lock_taken_during_phone", one(PHONE), [read(), { ...phoneOk(), during: takenLock }, read(PHONE), read(PHONE)]));
  add(sync("lease_cleared_during_info", one(NAME), [read(), { ...infoOk(), during: { [memberPath(AN)]: { syncLease: null } } }, read(NAME)]));
  add(sync("profile_deleted_during_phone", one(PHONE), [read(), { ...phoneOk(), during: { [memberPath(AN)]: null } }, read(PHONE)]));
  add(sync("person_lock_deleted_during_phone", one(PHONE), [read(), { ...phoneOk(), during: { [lockPath(MID)]: null } }, read(PHONE), read(PHONE)]));
  add(sync("change_deleted_during_first_read", one(PHONE), [{ ...read(), during: { [changePath(op(1))]: null } }]));
  // Lượt đầu bị treo quá 4 phút: lượt sau giành khóa, chỉ đối chiếu, không gửi lại; lượt đầu về thì không ghi được.
  add(sync("second_run_takes_over", one(PHONE), [
    read(), { ...phoneOk(), nested: { kind: "profile", id: AN, advance: 5 * MINUTE_MS } }, read(), read(PHONE),
  ]));
  add(sync("second_run_takes_over_arrived", [...one(PHONE), second], [
    read(), { ...phoneOk(), nested: { kind: "profile", id: AN, advance: 5 * MINUTE_MS } }, read(PHONE), read(PHONE), read(PHONE),
  ]));
  add(sync("second_run_too_early", one(PHONE), [
    read(), { ...phoneOk(), nested: { kind: "profile", id: AN, advance: 3 * MINUTE_MS } }, read(PHONE), read(PHONE),
  ]));
}

// ---------- Đăng ký ----------

const JOIN_PHONE = "0900000001";
const JOIN_UID = "f0e1d2c3b4a5968778695a4b3c2d1e0f";
const REG = registrationId(SHOP, JOIN_PHONE);
const regPath = `pos_member_registration_requests/${REG}`;
const INPUT = {
  shopId: SHOP, warehouseId: WAREHOUSE, fullName: "Trần Thị Bé", phone: JOIN_PHONE, memberCode: null, gender: "FEMALE",
  birthDate: "1995-05-06", email: "be.tran@example.invalid",
};
function intent(state, overrides = {}) {
  const at = iso(NOW - 2 * MINUTE_MS);
  return {
    input: INPUT, operationId: op(1), userId: "user-1", deviceId: "device-1", fingerprint: sha256(JSON.stringify(INPUT)),
    shopId: SHOP, warehouseId: WAREHOUSE, phone: JOIN_PHONE, fullName: INPUT.fullName, state, remoteUid: null, mid: null,
    lease: null, attempts: 1, lastError: null, createdAt: at, updatedAt: at, ...overrides,
  };
}
const joined = (uid = JOIN_UID, mid = "MID-0001") => ok({ uid, mid }, { msg: "Đăng ký thành công" });
const byPhone = (overrides = {}, item = {}) => ok({
  mid: "MID-0001", phone: JOIN_PHONE, realName: "Trần Thị Bé", sex: "female",
  items: [{ shopId: SHOP, shopName: "Cửa hàng số 1", uid: JOIN_UID, levelName: "Thường", storedValues: [], ...item }],
  ...overrides,
});
const joinedMember = (overrides = {}) => without({
  ...member(JOIN_UID, { ...without(INPUT, "shopId", "warehouseId", "memberCode") }), memberCode: null, mid: "MID-0001", ...overrides,
}, "profileRevision", "remoteConfirmedRevision", "remoteSnapshot", "syncStatus", "syncLease", "nickName");

function registration(name, data, hk, options = {}) {
  return {
    name: `reg_${name}`, base: "main", set: { ...(data === null ? {} : { [regPath]: data }), ...(options.set ?? {}) },
    shopId: SHOP, runs: (options.runs ?? [{}]).map((run) => ({ kind: "registration", id: REG, advance: 0, ...run })), hk,
  };
}

function registrationCases(add) {
  add(registration("prepared", intent("PREPARED", { attempts: 0 }), [joined()]));
  add(registration("in_flight", intent("HK_IN_FLIGHT"), [byPhone()]));
  add(registration("confirmed", intent("HK_CONFIRMED", { remoteUid: JOIN_UID, mid: "MID-0001" }), []));
  add(registration("completed", intent("COMPLETED", { remoteUid: JOIN_UID }), []));
  add(registration("needs_review", intent("NEEDS_REVIEW", { attempts: 6 }), []));
  add(registration("missing", null, []));
  add(registration("id_upper", intent("PREPARED"), [], { runs: [{ id: REG.toUpperCase() }] }));
  add(registration("id_short", intent("PREPARED"), [], { runs: [{ id: "abc" }] }));
  add(registration("lease_active", intent("HK_IN_FLIGHT", { lease: { token: "may", expiresAt: NOW + MINUTE_MS } }), []));
  add(registration("lease_expired", intent("HK_IN_FLIGHT", { lease: { token: "may", expiresAt: NOW - 1 } }), [byPhone()]));
  add(registration("join_network_then_found", intent("PREPARED", { attempts: 0 }), [NETWORK, byPhone()], { runs: [{}, { advance: MINUTE_MS }] }));
  add(registration("join_refused_then_not_found", intent("PREPARED", { attempts: 0 }), [refused(2001, "Lỗi"), refused(1, "Không có")], {
    runs: [{}, { advance: MINUTE_MS }],
  }));
  add(registration("find_network", intent("HK_IN_FLIGHT"), [NETWORK]));
  add(registration("find_other_phone", intent("HK_IN_FLIGHT"), [byPhone({ phone: "0900000099" })]));
  add(registration("find_other_shop", intent("HK_IN_FLIGHT"), [byPhone({}, { shopId: OTHER_SHOP })]));
  add(registration("fifth_attempt_fails", intent("HK_IN_FLIGHT", { attempts: 4 }), [NETWORK]));
  add(registration("sixth_attempt_fails", intent("HK_IN_FLIGHT", { attempts: 5 }), [NETWORK], { runs: [{}, { advance: MINUTE_MS }] }));
  add(registration("sixth_attempt_succeeds", intent("HK_IN_FLIGHT", { attempts: 5 }), [byPhone()]));
  add(registration("profile_exists", intent("HK_CONFIRMED", { remoteUid: JOIN_UID }), [], { set: { [memberPath(JOIN_UID)]: joinedMember() } }));
  add(registration("profile_other_store", intent("HK_CONFIRMED", { remoteUid: JOIN_UID }), [], {
    set: { [memberPath(JOIN_UID)]: joinedMember({ warehouseId: OTHER_WAREHOUSE }) },
  }));
  add(registration("profile_other_shop", intent("HK_CONFIRMED", { remoteUid: JOIN_UID }), [], {
    set: { [memberPath(JOIN_UID)]: joinedMember({ shopId: OTHER_SHOP }) },
  }));
  add(registration("profile_linked_other_phone", intent("HK_IN_FLIGHT"), [byPhone()], {
    set: { [memberPath(JOIN_UID)]: joinedMember({ phone: "0900000099" }) },
  }));
  add(registration("completed_by_the_device_meanwhile", intent("HK_IN_FLIGHT"), [
    { ...byPhone(), during: { [regPath]: { state: "COMPLETED", lease: null, remoteUid: JOIN_UID } } },
  ]));
  add(registration("two_runs_at_once", intent("HK_IN_FLIGHT"), [{ ...byPhone(), nested: { kind: "registration", id: REG } }]));
  add(registration("process_needs_review", intent("NEEDS_REVIEW", { attempts: 6 }), [], { runs: [{ kind: "process" }] }));
  add(registration("process_needs_review_leased", intent("NEEDS_REVIEW", { lease: { token: "may", expiresAt: NOW + MINUTE_MS } }), [], {
    runs: [{ kind: "process" }],
  }));
  add(registration("process_completed", intent("COMPLETED", { remoteUid: JOIN_UID }), [], {
    runs: [{ kind: "process" }], set: { [memberPath(JOIN_UID)]: joinedMember() },
  }));
}

// ---------- Chạy ----------

function jposCommit() {
  return execSync("git log -1 --format=%h -- src", { cwd: `${__dirname}/..` }).toString().trim();
}

async function runScenario(scenario) {
  await seed({ ...BASES[scenario.base], ...scenario.set });
  const before = await dump();
  if (scenario.shopId === null) delete process.env.HK_API_SHOP_ID;
  else process.env.HK_API_SHOP_ID = String(scenario.shopId);
  Object.assign(record, { seed: scenario.name, steps: [...scenario.hk], hk: [], random: [], problems: [], last: before });
  timers.setTime(NOW);
  record.active = true;
  const results = [];
  try {
    for (const run of scenario.runs) {
      if (run.advance) advance(run.advance);
      const outcome = await runOnce(run);
      results.push({ at: iso(Date.now()), ...outcome, seen: await changed() });
    }
  } finally {
    record.active = false;
    timers.setTime(NOW);
  }
  if (record.steps.length > 0) record.problems.push(`còn ${record.steps.length} phản hồi 鲸舰 chưa dùng`);
  const problems = record.problems.map((problem) => `${scenario.name}: ${problem} -> ${JSON.stringify(results)}`);
  return {
    entry: {
      name: scenario.name, base: scenario.base, set: clone(scenario.set), now: iso(NOW), shop_id: scenario.shopId,
      runs: scenario.runs, results, writes: changes(before, await dump()), hk: record.hk, random: record.random,
    },
    problems,
  };
}

test("sinh bộ tình huống việc nền thành viên qua backend JJL", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  timers = t.mock.timers;
  const cases = [];
  for (const group of [
    successCases, readFailureCases, phoneCases, infoCases, conflictCases, accessCases, attemptCases, uncertainCases, queueCases,
    lockCases, interleavingCases, registrationCases,
  ]) group((scenario) => cases.push(scenario));
  assert.equal(new Set(cases.map((item) => item.name)).size, cases.length, "trùng tên tình huống");
  const scenarios = [];
  const problems = [];
  for (const scenario of cases) {
    const { entry, problems: found } = await runScenario(scenario);
    scenarios.push(entry);
    problems.push(...found);
  }
  if (process.env.POS_MEMBER_JOB_SCENARIOS_DEBUG) {
    fs.writeFileSync(process.env.POS_MEMBER_JOB_SCENARIOS_DEBUG, `${scenarios.map((entry) => JSON.stringify({
      name: entry.name,
      results: entry.results.map((item) => item.error ? `${item.error.type}:${item.error.message}` : "ok"),
      hk: entry.hk.map((item) => `${JSON.parse(item.body).action}:${item.reply.kind}`),
      status: Object.entries(entry.writes).filter(([key]) => /changes\/[^/]+$|requests\/[^/]+$/.test(key))
        .map(([, value]) => value && `${value.status ?? value.state}|${value.lastError}|${value.nextAttemptAt ?? value.attempts}`),
      member: Object.entries(entry.writes).filter(([key]) => /^pos_members\/[^/]+$/.test(key)).map(([, value]) => value?.syncStatus),
    })).join("\n")}\n`, "utf8");
  }
  assert.deepEqual(problems, [], "phản hồi 鲸舰 soạn sẵn không khớp số lần JPOS gọi");

  // Soát nhanh: tình huống chính phải ra đúng như đọc từ code, để bộ sinh hỏng thì biết ngay.
  const byName = Object.fromEntries(scenarios.map((entry) => [entry.name, entry]));
  const statusOf = (name, number = 1) => byName[name].writes[changePath(op(number))]?.status;
  const actionsOf = (name) => byName[name].hk.map((item) => JSON.parse(item.body).action);
  const wanted = {
    phone_only: "SYNCED", name_only: "SYNCED", phone_and_name: "SYNCED", read_network: "RETRY_WAIT", read_network_name_only: "PARTIAL",
    phone_refused_plain: "NEEDS_ACTION", phone_send_network: "UNKNOWN", phone_verify_network: "UNKNOWN", conflict_phone: "NEEDS_ACTION",
    access_no_permission: "NEEDS_ACTION", retry_3_read_network: "RETRY_WAIT", retry_4_read_network: "NEEDS_ACTION",
    retry_4_send_network: "UNKNOWN", unknown_phone_not_arrived: "UNKNOWN", unknown_phone_arrived: "SYNCED", second_run_takes_over: "UNKNOWN",
    phone_refused_code_missing: "SYNCING", two_edits: "SYNCED", partial_phone_reverted: "NEEDS_ACTION",
  };
  const found = Object.fromEntries(Object.keys(wanted).map((name) => [name, statusOf(name)]));
  if (JSON.stringify(found) !== JSON.stringify(wanted)) assert.deepEqual(found, wanted);
  assert.equal(statusOf("two_edits", 2), "SYNCED");
  assert.deepEqual(actionsOf("phone_and_name"), [
    "member_getmember_uid", "member_change_phone", "member_getmember_uid", "member_info_modify", "member_getmember_uid", "member_getmember_uid",
  ]);
  assert.equal(byName.reg_prepared.writes[regPath].state, "COMPLETED");
  assert.equal(byName.reg_sixth_attempt_fails.writes[regPath].state, "NEEDS_REVIEW");
  assert.equal(byName.reg_process_needs_review.results[0].error.code, "failed-precondition");
  const WRITABLE = /^(pos_members|pos_member_profile_changes|pos_member_profile_locks|pos_member_registration_requests)\/[^/]+$|^(pos_member_profile_changes|pos_member_registration_requests)\/[^/]+\/attempts\/[^/]+$/;
  for (const entry of scenarios) assert.ok(Object.keys(entry.writes).every((item) => WRITABLE.test(item)), entry.name);

  if (process.env.POS_MEMBER_JOB_SCENARIOS_OUT) {
    fs.writeFileSync(process.env.POS_MEMBER_JOB_SCENARIOS_OUT, `${JSON.stringify({
      source: { jpos_commit: jposCommit(), generator: "functions/test/posMemberJobScenarios.emulator.js", generated_at: iso(NOW), tz: process.env.TZ },
      hk: { base_url: HK.baseUrl, app_id: HK.appId, key: HK.key }, bases: BASES, scenarios,
    }, null, 1)}\n`, "utf8");
  }
});
