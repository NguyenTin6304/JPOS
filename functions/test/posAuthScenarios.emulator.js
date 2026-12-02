/* eslint-disable @typescript-eslint/no-require-imports */
// JJL bước C, đợt 1: sinh bộ tình huống kiểm máy POS và kiểm thu ngân để backend JJL phát lại
// (jjl-data-sync, api/tests/fixtures/pos_auth_scenarios.json). Chạy chính code JPOS đã build (lib/), trên Firestore
// emulator, không bao giờ trên project thật. Chạy với TZ=UTC như Cloud Functions:
//
//   TZ=UTC FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 GCLOUD_PROJECT=demo-jjl-pos-auth \
//     POS_AUTH_SCENARIOS_OUT=<file> node --test test/posAuthScenarios.emulator.js
//
// Dữ liệu đều là dữ liệu giả (email đuôi example.invalid).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execSync } = require("node:child_process");

const PROJECT = "demo-jjl-pos-auth";
if (process.env.GCLOUD_PROJECT !== PROJECT || process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:8085") {
  throw new Error(`Chỉ chạy trên emulator 127.0.0.1:8085 với GCLOUD_PROJECT=${PROJECT}.`);
}
if (process.env.TZ !== "UTC") {
  throw new Error("Chạy với TZ=UTC: Cloud Functions chạy giờ UTC, mà Date.parse đọc giờ không ghi múi theo giờ máy.");
}

const { Timestamp } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
// Hàm encode của khung callable (đổi undefined thành null). firebase-functions không xuất nó trong "exports", nên nạp
// theo đường dẫn file.
const { encode } = require(path.resolve(__dirname, "../node_modules/firebase-functions/lib/common/providers/https.js"));
const { db } = require("../lib/config/firebase");
const { getPosAuthSession, resolvePosLoginIdentifier } = require("../lib/auth/functions");
const policy = require("../lib/services/posAuthPolicy");

const EMULATOR_DOCUMENTS =
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`;
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

const WAREHOUSE = "wh-store-1";
const OTHER_WAREHOUSE = "wh-store-2";
const MAIN_WAREHOUSE = "wh-main";
const DEVICE = "device-1";
const CREDENTIAL = "credential-of-device-1";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const clone = (value) => JSON.parse(JSON.stringify(value));

/** Ngày theo giờ Việt Nam, lệch `days` ngày so với hôm nay. */
function vnDate(days) {
  return new Date(Date.now() + VN_OFFSET_MS + days * DAY_MS).toISOString().slice(0, 10);
}

/** Bỏ các khóa trong `keys` khỏi bản sao của `value` (trường thiếu hẳn, khác với null). */
function without(value, ...keys) {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

// {"$timestamp": "<ISO>"} trong bộ tình huống là Timestamp của Firestore.
function toFirestore(value) {
  if (Array.isArray(value)) return value.map(toFirestore);
  if (value && typeof value === "object") {
    if (typeof value.$timestamp === "string") return Timestamp.fromDate(new Date(value.$timestamp));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toFirestore(item)]));
  }
  return value;
}

async function seed(firestore) {
  const response = await fetch(EMULATOR_DOCUMENTS, { method: "DELETE" });
  assert.equal(response.ok, true, "xóa dữ liệu emulator");
  for (const [collection, documents] of Object.entries(firestore)) {
    for (const [id, data] of Object.entries(documents)) {
      await db.collection(collection).doc(id).set(toFirestore(data));
    }
  }
}

/** Kết quả như khung callable trả cho app: lỗi HttpsError giữ mã và câu báo; lỗi khác thành internal "INTERNAL". */
function errorOutcome(error) {
  if (error instanceof HttpsError) {
    return {
      error: {
        status: error.httpErrorCode.canonicalName,
        message: error.message,
        http_status: error.httpErrorCode.status,
      },
    };
  }
  return { error: { status: "INTERNAL", message: "INTERNAL", http_status: 500 } };
}

const FUNCTIONS = { getPosAuthSession, resolvePosLoginIdentifier };

async function run(name, data, uid) {
  const request = { data, auth: uid ? { uid, token: { uid } } : undefined, rawRequest: {}, acceptsStreaming: false };
  const now = new Date().toISOString();
  try {
    return { now, expected: { result: encode(await FUNCTIONS[name].run(request)) } };
  } catch (error) {
    return { now, expected: errorOutcome(error) };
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
    valid_from: vnDate(-30),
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

function state(overrides = {}) {
  return {
    users: { "user-1": user() },
    roles: { cashier: { is_deleted: false, permissions: { "pos.login": true, "pos.sales.create": true } } },
    user_warehouse_roles: { "assign-1": assignment() },
    warehouses: {
      [WAREHOUSE]: { name: "Landmark Store", code: "LM81", type: "STORE", status: "ACTIVE", is_deleted: false, address: "Q1" },
      [OTHER_WAREHOUSE]: { name: "Beta Store", code: "BT01", type: "STORE", status: "ACTIVE", is_deleted: false },
      [MAIN_WAREHOUSE]: { name: "Kho Tong", code: "K0001", type: "MAIN", status: "ACTIVE", is_deleted: false },
    },
    pos_devices: { [DEVICE]: device() },
    ...overrides,
  };
}

// ---------- Tình huống gọi hàm ----------

function sessionCases() {
  const base = state();
  const session = (name, firestore, data = { device_auth: deviceAuth() }, uid = "user-1") =>
    ({ name, function: "getPosAuthSession", firestore, data, uid });
  const withAssignment = (name, overrides) =>
    session(name, state({ user_warehouse_roles: { "assign-1": assignment(overrides) } }));
  const withUser = (name, value) => session(name, state({ users: { "user-1": value } }));
  const withDevice = (name, value, data = { device_auth: deviceAuth() }, uid = "user-1") =>
    session(name, state({ pos_devices: value === null ? {} : { [DEVICE]: value } }), data, uid);
  const globalAdmin = state({
    roles: { admin: { is_deleted: false, permissions: { "*": true } } },
    user_warehouse_roles: { "assign-1": assignment({ warehouse_id: null, role_id: "admin" }) },
  });

  return [
    session("session_store_role", base),
    session("session_global_star", globalAdmin),
    session("session_global_pos_login", state({
      roles: { lead: { is_deleted: false, permissions: { "pos.login": true } } },
      user_warehouse_roles: { "assign-1": assignment({ warehouse_id: null, role_id: "lead" }) },
    })),
    session("session_role_without_pos_login", state({
      roles: { cashier: { is_deleted: false, permissions: { "pos.sales.create": true } } },
    })),
    session("session_pos_login_false", state({
      roles: { cashier: { is_deleted: false, permissions: { "pos.login": false, "*": "true" } } },
    })),
    withAssignment("session_other_store_only", { warehouse_id: OTHER_WAREHOUSE }),
    withAssignment("session_assignment_expired", { valid_until: vnDate(-1) }),
    withAssignment("session_assignment_future", { valid_from: vnDate(1) }),
    withAssignment("session_assignment_until_today", { valid_until: vnDate(0) }),
    withAssignment("session_assignment_from_today", { valid_from: vnDate(0) }),
    withAssignment("session_assignment_inactive", { is_active: false }),
    withAssignment("session_assignment_deleted", { is_deleted: true }),
    session("session_assignment_until_missing", state({
      user_warehouse_roles: { "assign-1": without(assignment(), "valid_until") },
    })),
    withAssignment("session_assignment_from_iso", { valid_from: "2026-01-01T00:00:00.000Z" }),
    withAssignment("session_assignment_from_timestamp", { valid_from: { $timestamp: "2026-01-01T00:00:00.000Z" } }),
    session("session_assignment_warehouse_missing", state({
      user_warehouse_roles: { "assign-1": without(assignment(), "warehouse_id") },
    })),
    withAssignment("session_assignment_bad_scope_origin", { scope_origin: "OTHER", assigned_by: 7 }),
    session("session_role_deleted", state({
      roles: { cashier: { is_deleted: true, permissions: { "pos.login": true } } },
    })),
    withAssignment("session_role_missing", { role_id: "ghost" }),
    session("session_role_permissions_not_map", state({
      roles: { cashier: { is_deleted: false, permissions: ["pos.login"] } },
    })),
    session("session_roles_merge_in_id_order", state({
      roles: {
        cashier: { is_deleted: false, permissions: { "pos.login": true, limit: 1 } },
        supervisor: { is_deleted: false, permissions: { limit: 2, refund: true } },
        report: { is_deleted: false, permissions: { "report.view": true } },
      },
      user_warehouse_roles: {
        "assign-2": assignment({ role_id: "supervisor" }),
        "assign-1": assignment({ role_id: "cashier" }),
        "assign-0": assignment({ warehouse_id: null, role_id: "report" }),
        "assign-9": assignment({ user_id: "user-2", role_id: "supervisor" }),
      },
    })),
    session("session_user_not_found", state({ users: {} })),
    withUser("session_user_suspended", user({ status: "SUSPENDED" })),
    withUser("session_user_deleted", user({ is_deleted: true })),
    withUser("session_user_status_unknown", user({ status: "PENDING" })),
    withUser("session_user_missing_field", without(user(), "full_name")),
    withUser("session_user_field_not_string", user({ employee_id: 1001 })),
    withUser("session_user_optional_fields", without(user({ workplace_facility_id: 42 }), "mfa_enabled")),
    withUser("session_user_workplace_null", user({ workplace_facility_id: null, mfa_enabled: true })),
    session("session_warehouse_main", state({
      pos_devices: { [DEVICE]: device({ warehouse_id: MAIN_WAREHOUSE }) },
      user_warehouse_roles: { "assign-1": assignment({ warehouse_id: MAIN_WAREHOUSE }) },
    })),
    session("session_warehouse_deleted", state({
      warehouses: { ...base.warehouses, [WAREHOUSE]: { ...base.warehouses[WAREHOUSE], is_deleted: true } },
    })),
    session("session_warehouse_inactive", state({
      warehouses: { ...base.warehouses, [WAREHOUSE]: { ...base.warehouses[WAREHOUSE], status: "INACTIVE" } },
    })),
    session("session_warehouse_minimal_fields", state({
      warehouses: { ...base.warehouses, [WAREHOUSE]: { type: "STORE", status: "ACTIVE", name: 5 } },
    })),
    session("session_device_empty_warehouse_global", {
      ...globalAdmin,
      pos_devices: { [DEVICE]: device({ warehouse_id: "" }) },
    }),
    session("session_payload_same_warehouse", base, { device_auth: deviceAuth(), payload: { warehouseId: WAREHOUSE } }),
    session("session_payload_other_warehouse", base,
      { device_auth: deviceAuth(), payload: { warehouseId: OTHER_WAREHOUSE } }),
    session("session_payload_warehouse_not_string", base, { device_auth: deviceAuth(), payload: { warehouseId: 5 } }),
    session("session_unknown_action", base, { device_auth: deviceAuth(), action: "khongCoChucNang" }),
    session("session_action_not_string", base, { device_auth: deviceAuth(), action: 5 }),
    session("session_not_logged_in", base, { device_auth: deviceAuth() }, null),
    session("device_missing_auth", base, {}),
    session("device_null_data", base, null),
    session("device_auth_not_object", base, { device_auth: "x" }),
    session("device_credential_not_string", base, { device_auth: deviceAuth({ device_credential: 123 }) }),
    session("device_wrong_credential", base, { device_auth: deviceAuth({ device_credential: "sai" }) }),
    withDevice("device_locked", device({ status: "LOCKED" })),
    withDevice("device_deleted", device({ is_deleted: true })),
    withDevice("device_no_warehouse", without(device(), "warehouse_id")),
    withDevice("device_warehouse_not_string", device({ warehouse_id: 7 })),
    withDevice("device_not_found", null),
    withDevice("device_hash_uppercase", device({ credential_hash: sha256(CREDENTIAL).toUpperCase() })),
    withDevice("device_hash_missing", without(device(), "credential_hash")),
    withDevice("device_checked_before_login", device({ status: "LOCKED" }), { device_auth: deviceAuth() }, null),
    session("device_empty_id", base, { device_auth: deviceAuth({ device_id: "" }) }),
    session("device_id_with_slash", base, { device_auth: deviceAuth({ device_id: "a/b" }) }),
  ];
}

function loginCases() {
  const firestore = state({
    users: {
      "user-1": user(),
      "user-2": user({ username: "Cashier.Two", email: "cashier.two@example.invalid", status: "SUSPENDED" }),
      "user-3": user({ username: "Dup.Phone.A", email: "dup.a@example.invalid" }),
      "user-4": user({ username: "Dup.Phone.B", email: "dup.b@example.invalid" }),
      "user-5": user({ username: "no.email", email: "   " }),
      "user-6": without(user({ email: "invalid@example.invalid" }), "username", "full_name"),
      "user-7": without(user({ username: "lost.user", email: "lost@example.invalid" }), "is_deleted"),
      "user-8": user({ username: "cashier.one", email: "second.match@example.invalid" }),
    },
    employee_profiles: {
      "p-1": { user_id: "user-1", phone: "0901 234 567", is_deleted: false },
      "p-2": { user_id: "user-2", phone: "0911222333", is_deleted: false },
      "p-3": { user_id: "user-3", phone: "0909000111", is_deleted: false },
      "p-4": { user_id: "user-4", phone: "090-900-0111", is_deleted: false },
      "p-6": { user_id: "user-6", phone: "0988777666", is_deleted: false },
      "p-7": { user_id: "user-1", phone: "0912345678", is_deleted: true },
      "p-8": { user_id: "user-1", phone: "0933444555", is_deleted: false },
      "p-9": { user_id: "user-1", phone: "0933.444.555", is_deleted: false },
    },
  });
  const login = (name, identifier, data) => ({
    name,
    function: "resolvePosLoginIdentifier",
    firestore,
    data: data ?? { device_auth: deviceAuth(), identifier },
    uid: null,
  });
  return [
    login("login_email_passthrough", "  someone@example.invalid  "),
    login("login_username_case_and_spaces", " CASHIER.one "),
    login("login_username_first_match_by_id", "cashier.ONE"),
    login("login_username_suspended", "cashier.two"),
    login("login_phone_formatted", "(090) 123-4567"),
    login("login_phone_duplicate_users", "0909000111"),
    login("login_phone_same_user_twice", "0933444555"),
    login("login_phone_suspended_user", "0911222333"),
    login("login_phone_invalid_user_record", "0988777666"),
    login("login_phone_deleted_profile", "0912345678"),
    login("login_blank_email_user", "no.email"),
    login("login_invalid_user_skipped", "ghost"),
    login("login_is_deleted_missing", "lost.user"),
    login("login_unicode_spaces", " cashier.one　"),
    login("login_phone_with_nbsp", "0901 234 567"),
    login("login_only_separators", "().-"),
    login("login_empty", "   "),
    login("login_length_160", "a".repeat(160)),
    login("login_length_161", "a".repeat(161)),
    login("login_emoji_length_160", "\u{1F600}".repeat(80)),
    login("login_emoji_length_162", "\u{1F600}".repeat(81)),
    login("login_not_string", 12345),
    login("login_bad_device", "cashier.one", { device_auth: deviceAuth({ device_credential: "sai" }), identifier: "cashier.one" }),
    login("login_no_device", "cashier.one", { identifier: "cashier.one" }),
  ];
}

// ---------- Tình huống luật thuần ----------

const DATE_VALUES = [
  "2026-12-02", "2024-02-29", "2026-02-29", "2026-02-30", "2026-13-01", "2026-00-10", "2026-12-00",
  "0099-01-01", "0100-01-01", "9999-12-31",
  "2026-12-02T10:00:00.000Z", "2026-12-02T10:00:00Z", "2026-12-02T10:00Z", "2026-12-02T10:00:00.5Z",
  "2026-12-02T10:00:00.123456Z", "2026-12-02T10:00:00+07:00", "2026-12-02T10:00:00-05:30", "2026-12-02T10:00:00",
  "2026-12-02T10:00", "2026-12-02T24:00:00Z", "2026-12-02T24:00:01Z", "2026-12-02T10:00:00z", "2026-12-02t10:00:00Z",
  "2026", "2026-12", "+002026-12-02T00:00:00Z", "2026-12-02 10:00:00", "2026-12-02T10:00:60Z", "2026-12-02T25:00:00Z",
  "2026-02-30T00:00:00Z", "2026-12-02T10:00:00+0700", "2026-12-02T10:00:00.Z",
  "Dec 2, 2026", " 2026-12-02", "2026-12-2", "2026/12/02", "garbage", "２０２６-12-02",
];

/** Mốc của một giá trị ngày như hàm JPOS hiểu, để thử ngay trước, đúng và ngay sau mốc. */
function boundaryOf(value, boundary) {
  const match = DATE_ONLY.exec(value);
  if (match) {
    const utc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    const start = utc - VN_OFFSET_MS;
    return boundary === "START" ? start : start + DAY_MS - 1;
  }
  return Date.parse(value);
}

function nowsAround(moment) {
  return Number.isFinite(moment)
    ? [moment - 1, moment, moment + 1]
    : [Date.UTC(1999, 0, 1), Date.UTC(2026, 11, 2), Date.UTC(2200, 0, 1)];
}

function ruleCases() {
  const active = [];
  const record = (assignmentValue, nowMs) => active.push({
    assignment: assignmentValue,
    now_ms: nowMs,
    expected: policy.isRoleAssignmentActive(assignmentValue, new Date(nowMs)),
  });
  const mapped = (overrides) => ({
    id: "a", user_id: "u", warehouse_id: "w", role_id: "r", assigned_by: "x",
    valid_from: "2000-01-01", valid_until: null, is_active: true, is_deleted: false, ...overrides,
  });
  for (const value of DATE_VALUES) {
    for (const nowMs of nowsAround(boundaryOf(value, "START"))) record(mapped({ valid_from: value }), nowMs);
    for (const nowMs of nowsAround(boundaryOf(value, "END"))) record(mapped({ valid_until: value }), nowMs);
  }
  const NOW = Date.UTC(2026, 11, 2, 3, 0, 0);
  for (const overrides of [
    { is_active: false }, { is_active: "true" }, { is_deleted: true }, { is_deleted: "true" },
    { warehouse_id: "" }, { warehouse_id: "   " }, { warehouse_id: null }, { warehouse_id: 5 },
    { valid_from: "" }, { valid_until: "" }, { valid_until: "2100-01-01" }, { valid_until: "1999-12-31" },
  ]) {
    record(mapped(overrides), NOW);
  }
  record(without(mapped({}), "warehouse_id"), NOW);
  record(without(mapped({}), "is_deleted"), NOW);

  const roles = {
    cashier: { id: "cashier", permissions: { "pos.login": true, limit: 1 }, is_deleted: false },
    supervisor: { id: "supervisor", permissions: { limit: 2, refund: true }, is_deleted: false },
    gone: { id: "gone", permissions: { "pos.login": true }, is_deleted: true },
  };
  const permissions = (assignments) => ({
    assignments,
    roles,
    expected: policy.buildScopedPermissions(assignments, new Map(Object.entries(roles))),
  });

  return {
    role_assignment_active: active,
    normalize_username: [
      "  Cashier.One ", "NGUYỄN.VĂN", " Admin　", "﻿user", "İstanbul", "ΟΔΟΣ", "a​b",
      " x ", "\u0085y\u0085", "\u001cz\u001f", "\t\n\v\f\r user \r\n",
    ].map((input) => ({ input, expected: policy.normalizeUsername(input) })),
    normalize_phone: [
      "0901 (234)-567", "090.123.4567", " 0901234567　", "+84 901 234 567", "\t0901234567\n",
      "0901​234567", "0901\u001c234567", "0901\u0085234567", "(((...)))", "", "0901﻿234567",
    ].map((input) => ({ input, expected: policy.normalizePhone(input) })),
    selectable_warehouse: [
      { type: "STORE", status: "ACTIVE" }, { type: "STORE", status: "ACTIVE", is_deleted: false },
      { type: "STORE", status: "ACTIVE", is_deleted: true }, { type: "STORE", status: "ACTIVE", is_deleted: "true" },
      { type: "MAIN", status: "ACTIVE" }, { type: "STORE", status: "INACTIVE" }, { type: "store", status: "ACTIVE" },
      null, [], "STORE", {},
    ].map((input) => ({ input, expected: policy.isSelectablePosWarehouse(input) })),
    usable_login_user: [
      null, { status: "ACTIVE", is_deleted: false }, { status: "SUSPENDED", is_deleted: false },
      { status: "ACTIVE", is_deleted: true }, { status: "ACTIVE" }, { status: "active", is_deleted: false },
    ].map((input) => ({ input, expected: policy.isUsableLoginUser(input) })),
    scoped_permissions: [
      permissions([mapped({ role_id: "cashier" }), mapped({ role_id: "supervisor" })]),
      permissions([mapped({ role_id: "supervisor" }), mapped({ role_id: "cashier" })]),
      permissions([mapped({ role_id: "cashier", warehouse_id: null }), mapped({ role_id: "supervisor", warehouse_id: "w2" })]),
      permissions([mapped({ role_id: "gone" }), mapped({ role_id: "missing" }), mapped({ role_id: "cashier", warehouse_id: "" })]),
      permissions([]),
    ],
  };
}

function jposCommit() {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

test("sinh bộ tình huống kiểm máy POS và thu ngân cho backend JJL", async () => {
  const calls = [];
  for (const scenario of [...sessionCases(), ...loginCases()]) {
    await seed(scenario.firestore);
    const { now, expected } = await run(scenario.function, scenario.data, scenario.uid);
    calls.push({ ...clone(scenario), now, expected });
  }
  const byName = Object.fromEntries(calls.map((call) => [call.name, call.expected]));

  // Vài điểm chắc chắn, để biết bộ sinh chạy đúng đường.
  assert.deepEqual(byName.session_store_role.result.warehouses.map((item) => item.id), [WAREHOUSE]);
  assert.equal(byName.session_global_star.result.permissions.global["*"], true);
  assert.equal(byName.session_not_logged_in.error.status, "UNAUTHENTICATED");
  assert.equal(byName.device_wrong_credential.error.status, "PERMISSION_DENIED");
  assert.equal(byName.login_username_case_and_spaces.result.email, "cashier.one@example.invalid");
  assert.equal(byName.login_empty.error.status, "INVALID_ARGUMENT");

  const output = {
    source: {
      jpos_commit: jposCommit(),
      generator: "functions/test/posAuthScenarios.emulator.js",
      generated_at: new Date().toISOString(),
      tz: process.env.TZ,
    },
    rules: ruleCases(),
    calls,
  };
  if (process.env.POS_AUTH_SCENARIOS_OUT) {
    fs.writeFileSync(process.env.POS_AUTH_SCENARIOS_OUT, `${JSON.stringify(output, null, 1)}\n`, "utf8");
  }
});
