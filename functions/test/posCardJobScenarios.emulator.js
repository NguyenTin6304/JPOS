/* eslint-disable @typescript-eslint/no-require-imports */
// JJL bước C, đợt 5, phần 5.3b: sinh bộ tình huống việc nền của thẻ để backend JJL phát lại
// (jjl-data-sync, api/tests/fixtures/pos_card_job_scenarios.json). Chạy chính code JPOS đã build (lib/):
// - `processCardReturnJob` (member/cardReturnWorker.ts): một lượt của lô gỡ thẻ;
// - `processPartnerCardRecovery` (member/partnerCardRecoveryWorker.ts): một lượt khôi phục thẻ đối tác;
// - `onMemberImportCacheChanged` (member/memberImportJobs.ts): xóa dấu nhập khi hồ sơ đổi mà không khớp bản nhập. Trên
//   Cloud Functions đây là trigger, nên bộ sinh chạy nó cho mỗi hồ sơ mà việc nền vừa ghi, và có vài lượt gọi thẳng.
//
// Trên Firestore emulator, không bao giờ trên project thật. Khung như posMemberJobScenarios.emulator.js (phần 5.3a) và
// posMemberCardScenarios.emulator.js (phần 4.3):
// - JoyWorld, 鲸舰 (HK): địa chỉ `.invalid`, tài khoản và khóa giả; `fetch` giả trả lần lượt các phản hồi soạn sẵn, chung
//   một hàng cho cả hai bên, theo đúng thứ tự gọi. Token JoyWorld đăng nhập sẵn (`warm`) hay chưa có (`cold`).
// - Giờ đóng băng, chỉ tiến khi tình huống cho (`runs[].advance`, `advance` và `nested.advance` của phản hồi).
// - Mã khóa, mã bản ghi lượt (`randomUUID`) và mã tài liệu tự sinh của Firestore (`attempts.add`) băm từ tên tình huống.
// - Một tình huống có thể chạy nhiều lượt liên tiếp (`runs`). Lúc gửi mỗi yêu cầu, và sau mỗi lượt: chụp các trường
//   Firestore đã đổi từ lần chụp trước. Rồi cho "bên khác" ghi (`during`), hay chạy chen một lượt khác (`nested`).
//
//   npm run build && TZ=UTC FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 GCLOUD_PROJECT=demo-jjl-pos-card-jobs \
//     POS_CARD_JOB_SCENARIOS_OUT=<file> node --test test/posCardJobScenarios.emulator.js
//
// Bộ sinh tự chia 4 phần chạy song song, mỗi phần một tiến trình và một project giả riêng trên emulator, rồi ghép lại đúng
// thứ tự. POS_CARD_JOB_SCENARIOS_DEBUG=<file> (không bắt buộc) ghi thêm bản tóm tắt mỗi tình huống;
// POS_CARD_JOB_SCENARIOS_ONLY=<regex> chỉ chạy các tình huống khớp tên, không ghi bộ tình huống.
//
// Dữ liệu đều là dữ liệu giả: số điện thoại 09000000xx, email đuôi example.invalid, mã thẻ và chip giả.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const nodeCrypto = require("node:crypto");
const os = require("node:os");
const { execFile, execSync } = require("node:child_process");

// Tiến trình con chạy một phần: "2/4" là phần 2 trong 4, trên project giả "demo-jjl-pos-card-jobs-2".
const PARTS = 4;
const PART = /^([1-9])\/([1-9])$/.exec(process.env.POS_CARD_JOB_SCENARIOS_PART ?? "");
const PROJECT = `demo-jjl-pos-card-jobs${PART ? `-${PART[1]}` : ""}`;
if (process.env.GCLOUD_PROJECT !== PROJECT || process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:8085") {
  throw new Error(`Chỉ chạy trên emulator 127.0.0.1:8085 với GCLOUD_PROJECT=${PROJECT}.`);
}
if (process.env.TZ !== "UTC") throw new Error("Chạy với TZ=UTC: Cloud Functions chạy giờ UTC.");
for (const name of [
  "HK_API_BASE_URL", "HK_API_APP_ID", "HK_API_KEY", "HK_API_VERSION", "HK_API_SHOP_ID", "HK_MEMBER_IMPORT_BASE_URL",
  "JOYWORLD_USER", "JOYWORLD_PASS", "JOYWORLD_BASE_URL", "SHADOW_BACKEND_URL",
]) {
  if (process.env[name] !== undefined) {
    throw new Error(`Bỏ biến ${name}: bộ sinh tự đặt khóa giả, không gọi 鲸舰, JoyWorld hay backend thật.`);
  }
}

const WAREHOUSE = "wh-store-1";
const OTHER_WAREHOUSE = "wh-store-2";
const HK = { baseUrl: "http://hk.jjl.invalid:8099", appId: "jjl-hk-app-id-gia", key: "jjl-hk-key-gia" };
const JW = { baseUrl: "http://joyworld.jjl.invalid", user: "jjl-jw-user-gia", pass: "jjl-jw-pass-gia" };
process.env.HK_API_BASE_URL = HK.baseUrl;
process.env.HK_API_APP_ID = HK.appId;
process.env.HK_API_KEY = HK.key;
process.env.JOYWORLD_BASE_URL = JW.baseUrl;
process.env.JOYWORLD_USER = JW.user;
process.env.JOYWORLD_PASS = JW.pass;

const RealDate = Date;
// Mã tài liệu tự sinh của `collection.add()`. Thư viện không xuất hàm này trong "exports", nên nạp theo đường dẫn file.
const firestoreUtil = require(path.resolve(__dirname, "../node_modules/@google-cloud/firestore/build/src/util.js"));
const { FieldValue } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { db } = require("../lib/config/firebase");
const { processCardReturnJob } = require("../lib/member/cardReturnWorker");
const { processPartnerCardRecovery } = require("../lib/member/partnerCardRecoveryWorker");
const { onMemberImportCacheChanged } = require("../lib/member/memberImportJobs");
const { importHash, importShard, normalizeImportRow } = require("../lib/member/memberImportPolicy");
const catalog = require("../lib/services/joyworldCatalogService");

const EMULATOR_DOCUMENTS =
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`;
const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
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

const record = { active: false, warming: false, seed: "", steps: [], calls: [], random: {}, problems: [], last: {} };
const real = { fetch: globalThis.fetch, randomUUID: nodeCrypto.randomUUID, autoId: firestoreUtil.autoId };
let timers = null;
const advance = (ms) => timers.setTime(Date.now() + ms);

function take(tag, make) {
  const list = (record.random[tag] ??= []);
  const value = make(sha256(`${tag}:${record.seed}:${list.length + 1}`));
  list.push(value);
  return value;
}

function uuidOf(hex) {
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// Khung gọi trực tiếp hàm bị thay: dòng 0 là "Error", 1 là callerFrame, 2 là hàm thay thế, 3 là nơi gọi.
const callerFrame = () => (new Error().stack ?? "").split("\n")[3] ?? "";
nodeCrypto.randomUUID = function randomUUID(...args) {
  if (record.active) {
    const stack = callerFrame();
    if (/\b(processCardReturnJob|processPartnerCardRecovery)\b/.test(stack)) return take("leaseToken", uuidOf);
    if (/[\\/]cardReturnWorker\.js:/.test(stack)) return take("attemptId", uuidOf);
    if (/[\\/]lib[\\/]/.test(stack)) record.problems.push(`randomUUID lạ: ${stack.trim()}`);
  }
  return real.randomUUID(...args);
};
firestoreUtil.autoId = () => (record.active ? take("documentId", (hex) => hex.slice(0, 20)) : real.autoId());

const signalTimeouts = new WeakMap();
AbortSignal.timeout = function timeout(ms) {
  const controller = new AbortController();
  signalTimeouts.set(controller.signal, { ms, controller });
  return controller.signal;
};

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
  returnCard: "/member/cashier/MemberCard/return/confirm",
};

function warmReply(pathname, init) {
  if (pathname === P.managerLogin) return { success: true, data: { token: WARM.manager } };
  if (pathname === P.workplaces) return { success: true, data: [{ workPlaceId: WARM.workPlaceId }] };
  if (pathname === P.cashierLogin) {
    return { success: true, data: { token: WARM.cashier, shopId: Number(init.headers["JJ-SHOPID"]), expiresIn: WARM.expiresIn } };
  }
  return null;
}

// JoyWorld và 鲸舰 giả: mỗi phản hồi ghi bên nhận (`to`) và đường dẫn (JoyWorld) hay tên lệnh (鲸舰) phải tới. Lỗi ném ra
// ở đây bị code JPOS bắt, nên chỗ sai của bộ sinh ghi vào `problems`.
globalThis.fetch = async function fetch(input, init = {}) {
  const url = String(input);
  if (record.warming) {
    const body = url.startsWith(`${JW.baseUrl}/`) ? warmReply(new URL(url).pathname, init) : null;
    if (!body) throw new Error(`bo-sinh: dang nhap san la ${url}`);
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (!record.active) return real.fetch(input, init);
  const to = url.startsWith(`${JW.baseUrl}/`) ? "jw" : url.startsWith(`${HK.baseUrl}/`) ? "hk" : null;
  if (!to) {
    record.problems.push(`fetch lạ: ${init.method ?? "GET"} ${url}`);
    throw new Error("bo-sinh: fetch la");
  }
  const target = to === "jw" ? new URL(url).pathname : JSON.parse(init.body).action;
  const reply = record.steps.shift();
  if (!reply) {
    record.problems.push(`gọi quá số phản hồi đã soạn: ${to} ${target}`);
    throw new Error("bo-sinh: het phan hoi");
  }
  if (reply.to !== to || reply.target !== target) {
    record.problems.push(`phản hồi soạn cho ${reply.to} ${reply.target} mà JPOS gọi ${to} ${target}`);
  }
  const timeout = init.signal ? signalTimeouts.get(init.signal) : undefined;
  const step = {
    to, method: init.method ?? "GET", url, headers: { ...init.headers }, body: init.body === undefined ? null : init.body,
    timeout: timeout ? timeout.ms : null, reply,
  };
  record.calls.push(step);
  step.seen = await observe();
  if (reply.during) {
    await applyDuring(reply.during);
    record.last = await dump();
  }
  if (reply.advance) advance(reply.advance);
  if (reply.nested) {
    if (reply.nested.advance) advance(reply.nested.advance);
    step.nested = await runOnce(reply.nested);
    step.nested.seen = await observe();
  }
  if (reply.kind === "network") throw new TypeError("fetch failed");
  if (reply.kind === "timeout") {
    timeout.controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    throw init.signal.reason;
  }
  return new Response(reply.body, { status: reply.status, statusText: reply.statusText, headers: reply.headers });
};

/** Chạy trigger `onMemberImportCacheChanged` cho mọi hồ sơ việc nền vừa ghi, rồi trả các trường đã đổi từ lần chụp trước
 * và chụp lại. Lần ghi của "bên khác" (`during`) không tính: đã nằm trong bản chụp trước. */
async function observe() {
  let now = await dump();
  let triggered = false;
  for (const documentPath of new Set([...Object.keys(record.last), ...Object.keys(now)])) {
    const uid = /^pos_members\/([^/]+)$/.exec(documentPath)?.[1];
    const before = record.last[documentPath];
    const after = now[documentPath];
    if (uid === undefined || canonical(before ?? null) === canonical(after ?? null)) continue;
    await cacheChanged(uid, before, after);
    triggered = true;
  }
  if (triggered) now = await dump();
  const fields = fieldChanges(record.last, now);
  record.last = now;
  return fields;
}

const cacheChanged = (uid, before, after) => onMemberImportCacheChanged.run({
  data: { before: { data: () => before }, after: { data: () => after } }, params: { memberUid: uid },
});

/** Một lượt việc nền: kết quả, hay lỗi mà Cloud Functions sẽ thấy (hàng đợi, trigger chạy lại). */
async function runOnce(run) {
  try {
    if (run.kind === "return") await processCardReturnJob(run.id);
    else if (run.kind === "recovery") await processPartnerCardRecovery(run.id);
    else if (run.kind === "cache") await cacheChanged(run.id, run.before ?? undefined, run.after ?? undefined);
    else throw new Error(`loại lạ ${run.kind}`);
    return { result: null };
  } catch (error) {
    return {
      error: {
        type: error?.constructor?.name ?? typeof error,
        message: String(error?.message ?? error),
        ...(error instanceof HttpsError ? { code: error.code } : {}),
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

/** Mọi tài liệu trên emulator, kể cả collection con, theo đường dẫn. `everything` false: chỉ các collection `pos_`, để chụp
 * nhanh lúc đang chạy; người dùng, quyền, điểm bán chỉ so ở đầu và cuối tình huống. */
async function dump(everything = false) {
  const documents = {};
  const walk = async (collections) => {
    await Promise.all(collections.map(async (collection) => {
      const references = await collection.listDocuments();
      const snapshots = references.length > 0 ? await db.getAll(...references) : [];
      for (const snapshot of snapshots) if (snapshot.exists) documents[snapshot.ref.path] = clone(snapshot.data());
      await Promise.all(references.map(async (reference) => walk(await reference.listCollections())));
    }));
  };
  const collections = await db.listCollections();
  await walk(everything ? collections : collections.filter((collection) => collection.id.startsWith("pos_")));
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

/** Một bên khác ghi Firestore lúc JPOS chờ: null là xóa tài liệu, trường {"$undefined": true} là xóa trường; tài liệu chưa
 * có thì tạo. Trường kiểu map được thay cả trường. */
async function applyDuring(during) {
  for (const [documentPath, fields] of Object.entries(during)) {
    const reference = db.doc(documentPath);
    if (fields === null) await reference.delete();
    else if (!(await reference.get()).exists) await reference.set(fields);
    else {
      await reference.update(Object.fromEntries(Object.entries(fields).map(([key, value]) => [
        key, value && typeof value === "object" && value.$undefined === true ? FieldValue.delete() : value,
      ])));
    }
  }
}

// ---------- Phản hồi giả ----------

const reply = (status, body, statusText = "", headers = { "content-type": "application/json" }) =>
  ({ kind: "response", status, statusText, headers, body });
const NETWORK = { kind: "network" };
const TIMEOUT = { kind: "timeout" };
const HTTP_ERROR = reply(502, "Bad Gateway", "Bad Gateway");
const NOT_JSON = reply(200, "<html>Bad gateway</html>", "OK", { "content-type": "text/html" });
const raw = (body) => reply(200, JSON.stringify(body), "OK");
const jwOk = (data, extra = {}) => raw({ success: true, code: 200, msg: "", data, ...extra });
const jwRefused = (msg, extra = {}) => raw({ success: false, code: 500, msg, data: null, ...extra });
const hkOk = (data, extra = {}) => raw({ success: true, msg: "", code: 0, data, desc: "", ...extra });
const hkRefused = (code, msg, extra = {}) => raw({ success: false, msg, code, data: null, desc: "", ...extra });
/** Một bước gửi JoyWorld (`path`) hay 鲸舰 (`action`), kèm phản hồi. `extra`: `during`, `nested`, `advance`. */
const jw = (target, response, extra = {}) => ({ ...response, to: "jw", target, ...extra });
const hk = (target, response, extra = {}) => ({ ...response, to: "hk", target, ...extra });
const BY_UID = "member_getmember_uid";
const CARDS = "member_getmembercode";
const SWITCH = "member_switch_status";
const LIST = "member_list";
const login = (token = "jw-cashier-again") => [
  jw(P.workplaces, jwOk([{ workPlaceId: "wp-1" }])),
  jw(P.cashierLogin, jwOk({ token, shopId: SHOP, expiresIn: 60 })),
];

// ---------- Dữ liệu mẫu ----------

const SHOP = 101;
const OTHER_SHOP = 102;
const AN = "uid-an";
const BINH = "uid-binh";
const CHI = "uid-chi";
const GIANG = "uid-giang";
const memberPath = (uid) => `pos_members/${uid}`;
const cardLockPath = (code, shopId = SHOP) => `pos_member_card_locks/${sha256(`${shopId}:${code}`)}`;
const accountLockPath = (uid) => `pos_member_card_locks/member-${uid}`;
const shardPath = (uid, shopId = SHOP) => `pos_member_import_state/${shopId}-shard-${importShard(uid)}`;
const op = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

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
  "users/user-5": user({ username: "return", email: "return@example.invalid", employee_id: "E005" }),
  "users/user-9": user({ username: "locked", email: "locked@example.invalid", employee_id: "E009", status: "SUSPENDED" }),
  "roles/editor": {
    is_deleted: false, permissions: { "pos.login": true, "pos.members.return_card": true, "pos.members.restore_card": true },
  },
  "roles/viewer": { is_deleted: false, permissions: { "pos.login": true } },
  "roles/admin": { is_deleted: false, permissions: { "*": true } },
  "roles/return_only": { is_deleted: false, permissions: { "pos.login": true, "pos.members.return_card": true } },
  "user_warehouse_roles/assign-1": assignment(),
  "user_warehouse_roles/assign-2": assignment({ user_id: "user-2", role_id: "viewer" }),
  "user_warehouse_roles/assign-3": assignment({ user_id: "user-3", warehouse_id: OTHER_WAREHOUSE }),
  "user_warehouse_roles/assign-4": assignment({ user_id: "user-4", role_id: "admin", warehouse_id: null }),
  "user_warehouse_roles/assign-5": assignment({ user_id: "user-5", role_id: "return_only" }),
  "user_warehouse_roles/assign-9": assignment({ user_id: "user-9" }),
  [`warehouses/${WAREHOUSE}`]: {
    name: "Landmark Store", code: "LM81", type: "STORE", status: "ACTIVE", is_deleted: false, address: "Q1",
  },
  [`warehouses/${OTHER_WAREHOUSE}`]: { name: "Beta Store", code: "BT01", type: "STORE", status: "ACTIVE", is_deleted: false },
};
const BASES = { main: MAIN };

const PEOPLE = {
  [AN]: { mid: "mid-an", fullName: "Nguyễn Văn An", phone: "0900000011", gender: "MALE" },
  [BINH]: { mid: "mid-binh", fullName: "Trần Bình", phone: "0900000012", gender: "MALE" },
  [CHI]: { mid: "mid-chi", fullName: "Lê Thị Chi", phone: "0900000013", gender: "FEMALE" },
  [GIANG]: { mid: "MID-GIANG", fullName: "Trương Giang", phone: "0900000016", gender: "MALE" },
};
const card = (uid, number) => ({
  uid, code: `CARD-${uid.slice(4).toUpperCase()}-${number}`, chip: sha256(`${uid}:${number}`).slice(0, 16).toUpperCase(),
  link: `link-${uid.slice(4)}-${number}`,
});
const A1 = card(AN, 1);
const A2 = card(AN, 2);
const A3 = card(AN, 3);
const A4 = card(AN, 4);
const B1 = card(BINH, 1);
const C1 = card(CHI, 1);
const snapshotCard = (item) => ({ memberCode: item.code, icCard: item.chip, category: 1 });

/** Hồ sơ trên danh sách thành viên của 鲸舰 (bản JPOS nhập vào `hkSnapshot`). */
function listRow(uid, cards = [], overrides = {}) {
  const person = PEOPLE[uid];
  return {
    memberAcctId: uid, memberId: person.mid, shopId: SHOP, realName: person.fullName, phone: person.phone, sex: "1",
    isEnabled: true, coinBal2: 35, money: 0, memberCardList: cards.map(snapshotCard), ...overrides,
  };
}

/** Hồ sơ POS đã nhập từ danh sách của 鲸舰: `cards` là các thẻ trong bản nhập, thẻ đầu là thẻ chính. */
function member(uid, cards = [], overrides = {}) {
  const person = PEOPLE[uid];
  const hkSnapshot = overrides.hkSnapshot === undefined ? listRow(uid, cards) : overrides.hkSnapshot;
  return {
    schemaVersion: 1, remoteUid: uid, mid: person.mid, memberCode: cards[0]?.code ?? null, fullName: person.fullName,
    phone: person.phone, nickName: "", gender: person.gender, birthDate: null, email: null, shopId: SHOP,
    warehouseId: WAREHOUSE, createdBy: "user-1", updatedBy: "user-1", createdAt: "2026-11-01T03:00:00.000Z",
    updatedAt: "2026-12-01T03:00:00.000Z", lastRemoteSyncAt: "2026-11-01T03:00:00.000Z",
    hkSnapshot, hkImportHash: importHash(listRow(uid, cards)), hkImportedAt: "2026-11-20T01:00:00.000Z",
    hkImportCompleteness: "member_list", hkImportMissingFields: ["email"], ...overrides,
  };
}
/** Dấu nhập của một mảnh: `uids` là các hồ sơ có dấu khớp bản nhập. */
const shard = (uid, hash) => ({ shopId: SHOP, hashes: { "uid-khac": "f".repeat(64), [uid]: hash } });

const OPAQUE = "2026-12-30T02:58:00.000Z";

// ---------- Lô gỡ thẻ ----------

const JOB = "11111111-2222-4333-8444-555555555555";
const jobPath = (id = JOB) => `pos_member_card_return_jobs/${id}`;
const HOLDINGS = { [AN]: [A1, A2], [BINH]: [B1], [CHI]: [C1] };
const PENDING_STATES = ["READY", "SENDING", "UNKNOWN", "HK_CONFIRMED", "LOCAL_PENDING"];

function owner(item, overrides = {}) {
  const person = PEOPLE[item.uid];
  return {
    uid: item.uid, mid: person.mid, memberCode: item.code, cardUuid: item.chip, memberCardId: item.link,
    fullName: person.fullName, phone: person.phone, memberLevelType: 1, shopId: SHOP, ...overrides,
  };
}
/** Một thẻ của lô, như `createMemberCardReturnJob` ghi. */
const line = (number, item, overrides = {}) => ({
  operationId: op(number), owner: owner(item), state: "READY", attempts: 0, lastError: null, mutationSent: false, ...overrides,
});
/** Thẻ đã gửi lệnh gỡ ở lượt trước. */
const sent = (number, item, state, overrides = {}) =>
  line(number, item, { state, attempts: 1, mutationSent: true, knownRejected: false, lastError: "cũ", ...overrides });
const job = (items, overrides = {}) => ({
  jobId: JOB, requestHash: sha256("lo-1"), shopId: SHOP, warehouseId: WAREHOUSE, createdBy: "user-1", deviceId: "device-1",
  status: "QUEUED", items, lease: null, createdAt: OPAQUE, updatedAt: OPAQUE, ...overrides,
});

/** Tình huống một lô. Hồ sơ của mọi chủ thẻ trong lô có sẵn, kèm dấu nhập khớp; `members` thay từng hồ sơ (null là
 * không có), `shards` thay từng tài liệu dấu nhập. */
function batch(name, items, steps, options = {}) {
  const set = {};
  for (const uid of new Set(items.map((item) => item.owner.uid))) {
    const profile = options.members?.[uid] === undefined ? member(uid, HOLDINGS[uid]) : options.members[uid];
    if (profile === null) continue;
    set[memberPath(uid)] = profile;
    const hashes = set[shardPath(uid)]?.hashes ?? {};
    set[shardPath(uid)] = { shopId: SHOP, hashes: { ...hashes, "uid-khac": "f".repeat(64), [uid]: profile.hkImportHash ?? "e".repeat(64) } };
  }
  if (options.noJob !== true) set[jobPath()] = without(job(items, options.job), ...(options.dropJob ?? []));
  for (const [documentPath, data] of Object.entries(options.set ?? {})) {
    if (data === null) delete set[documentPath];
    else set[documentPath] = data;
  }
  return {
    name, base: "main", set, shopId: options.shopId === undefined ? SHOP : options.shopId, jwCache: options.jwCache ?? "warm",
    runs: (options.runs ?? [{}]).map((run) => ({ kind: "return", id: JOB, advance: 0, ...run })), steps,
  };
}

const entry = (item, overrides = {}) => ({
  memberAcctId: item.uid, memberId: PEOPLE[item.uid].mid, phone: PEOPLE[item.uid].phone, memberCode: item.code,
  realName: PEOPLE[item.uid].fullName, shopId: SHOP, memberLevelType: 1, ...overrides,
});
const found = (item, overrides = {}, extra = {}) => jw(P.list, jwOk([entry(item, overrides)]), extra);
const cardOutput = (item, overrides = {}) => ({ memberCode: item.code, icCard: item.chip, memberCardId: item.link, ...overrides });
const accountData = (item, overrides = {}) => ({
  memberAcctId: item.uid, memberId: PEOPLE[item.uid].mid, shopId: SHOP, isEnabled: true, memberLevelId: "level-1",
  memberLevelType: 1, realName: PEOPLE[item.uid].fullName, phone: PEOPLE[item.uid].phone, memberCode: item.code,
  memberCardOutputs: [cardOutput(item)], ...overrides,
});
const accountOf = (item, overrides = {}, extra = {}) => jw(P.details, jwOk(accountData(item, overrides)), extra);
const holder = (item) => [found(item), accountOf(item)];
const NO_HOLDER = jwRefused("Không tìm thấy thông tin thành viên");
const noHolder = (extra = {}) => jw(P.list, NO_HOLDER, extra);
const unbind = (response = jwOk(true, { msg: "Gỡ thẻ thành công" }), extra = {}) => jw(P.returnCard, response, extra);
const hkCard = (item) => ({ category: 1, memberCode: item.code, icCard: item.chip, remark: "" });
const cardsLeft = (items = [], extra = {}) => hk(CARDS, hkOk(items.map(hkCard)), extra);
const free = (extra = {}) => jw(P.check, jwOk(null), extra);
const verified = (left = []) => [cardsLeft(left), noHolder(), free()];
/** Gỡ trọn một thẻ: đọc chủ thẻ (2 yêu cầu), gửi lệnh gỡ, kiểm lại (3 yêu cầu). `left`: các thẻ còn lại của người đó. */
const returned = (item, left = []) => [...holder(item), unbind(), ...verified(left)];

function returnSuccessCases(add) {
  const one = [line(1, A1)];
  add(batch("one_card", one, returned(A1, [A2])));
  add(batch("last_card", one, returned(A1), { members: { [AN]: member(AN, [A1]) } }));
  add(batch("gone_by_empty_list", one, [...holder(A1), unbind(), cardsLeft([A2]), jw(P.list, jwOk([])), free()]));
  add(batch("gone_by_english_message", one, [
    ...holder(A1), unbind(), cardsLeft([A2]), jw(P.list, jwRefused(" member information NOT found. ")), free(),
  ]));
  add(batch("primary_is_other_card", [line(1, A2)], returned(A2, [A1])));
  add(batch("primary_missing", one, returned(A1, [A2]), { members: { [AN]: without(member(AN, [A1, A2]), "memberCode") } }));
  add(batch("primary_null", one, returned(A1, [A2]), { members: { [AN]: member(AN, [A1, A2], { memberCode: null }) } }));
  add(batch("remaining_first_without_code", one, [
    ...holder(A1), unbind(), hk(CARDS, hkOk([{ memberCode: null }, { memberCode: "" }, { memberCode: 5 }, {}, hkCard(A3), hkCard(A2)])),
    noHolder(), free(),
  ]));
  add(batch("remaining_without_codes", one, [...holder(A1), unbind(), hk(CARDS, hkOk([{ memberCode: null }])), noHolder(), free()]));
  add(batch("two_cards_same_member", [line(1, A1), line(2, A2)], [...returned(A1, [A2]), ...returned(A2)]));
  add(batch("two_members", [line(1, A1), line(2, B1)], [...returned(A1, [A2]), ...returned(B1)]));
  const four = member(AN, [A1, A2, A3, A4]);
  add(batch("four_cards", [line(1, A1), line(2, A2), line(3, A3), line(4, A4)], [
    ...returned(A1, [A2, A3, A4]), ...returned(A2, [A3, A4]), ...returned(A3, [A4]), ...returned(A4),
  ], { members: { [AN]: four }, runs: [{}, { advance: 2 * SECOND_MS }] }));
  add(batch("four_cards_one_finished", [line(1, A1, { state: "COMPLETED", attempts: 1 }), line(2, A2), line(3, A3), line(4, A4)], [
    ...returned(A2, [A3, A4]), ...returned(A3, [A4]), ...returned(A4),
  ], { members: { [AN]: four } }));
  add(batch("imported_member_of_the_shop", [line(1, C1)], returned(C1), {
    members: { [CHI]: member(CHI, [C1], { warehouseId: "hk-shop-101", hkImportUnassigned: true, createdBy: "hk-member-import" }) },
  }));
  add(batch("by_admin", one, returned(A1, [A2]), { job: { createdBy: "user-4" } }));
  add(batch("by_return_only_role", one, returned(A1, [A2]), { job: { createdBy: "user-5" } }));
  add(batch("chip_in_lower_case", one, [
    found(A1), accountOf(A1, { memberCardOutputs: [cardOutput(A1, { icCard: A1.chip.toLowerCase() })] }), unbind(), ...verified([A2]),
  ]));
  add(batch("link_not_recorded", [line(1, A1, { owner: owner(A1, { memberCardId: "" }) })], returned(A1, [A2])));
  add(batch("link_in_id_field", one, [
    found(A1), accountOf(A1, { memberCardOutputs: [{ memberCode: A1.code, icCard: A1.chip, id: A1.link }] }), unbind(), ...verified([A2]),
  ]));
  add(batch("owner_details_changed", one, [
    found(A1, { realName: "Tên Mới" }), accountOf(A1, { realName: "Tên Mới", phone: "0900000099" }), unbind(), ...verified([A2]),
  ]));
  // Thẻ không còn ai giữ ngay lúc đọc: không gửi lệnh gỡ, chỉ kiểm rồi sửa hồ sơ.
  add(batch("already_free", one, [noHolder(), ...verified([A2])]));
  add(batch("cold_login", one, [jw(P.managerLogin, jwOk({ token: "jw-manager-cold" })), ...login("jw-cashier-cold"), ...returned(A1, [A2])], {
    jwCache: "cold",
  }));
}

function returnProfileCases(add) {
  const one = [line(1, A1)];
  const steps = returned(A1, [A2]);
  const profile = (name, overrides, options = {}) => add(batch(`profile_${name}`, one, steps, {
    ...options, members: { [AN]: without(member(AN, [A1, A2], overrides), ...(options.drop ?? [])) },
  }));
  const row = (overrides) => listRow(AN, [A1, A2], overrides);
  profile("without_snapshot", {}, { drop: ["hkSnapshot"] });
  profile("snapshot_null", { hkSnapshot: null });
  profile("snapshot_without_cards", { hkSnapshot: without(row(), "memberCardList") });
  profile("snapshot_cards_text", { hkSnapshot: row({ memberCardList: "CARD-AN-1" }) });
  profile("snapshot_cards_empty", { hkSnapshot: row({ memberCardList: [] }) });
  profile("snapshot_card_null", { hkSnapshot: row({ memberCardList: [snapshotCard(A1), null] }) });
  profile("snapshot_text", { hkSnapshot: "x" });
  // Thẻ không có trong bản nhập: hồ sơ không đổi bản nhập, dấu nhập còn nguyên.
  const other = listRow(AN, [A2]);
  profile("card_not_in_snapshot", { hkSnapshot: other, hkImportHash: importHash(other) });
  profile("card_twice_in_snapshot", { hkSnapshot: row({ memberCardList: [A1, A2, A1].map(snapshotCard) }) });
  profile("never_imported", {}, { drop: ["hkSnapshot", "hkImportHash", "hkImportedAt"] });
  profile("snapshot_without_mark", {}, { drop: ["hkImportHash"] });
  profile("mark_already_stale", { hkImportHash: "d".repeat(64) });
  const marks = (name, data) => add(batch(`mark_${name}`, one, steps, { set: { [shardPath(AN)]: data } }));
  marks("shard_missing", null);
  marks("newer_import", shard(AN, "a".repeat(64)));
  marks("not_recorded", { shopId: SHOP, hashes: { "uid-khac": "f".repeat(64) } });
  marks("without_hashes", { shopId: SHOP });
  marks("empty", { shopId: SHOP, hashes: { [AN]: "" } });
}

function returnMissingMemberCases(add) {
  const one = [line(1, A1)];
  const dto = (overrides = {}) => ({
    uid: AN, mid: "mid-an", memberCode: A2.code, phone: "0900000011", realName: "Nguyễn Văn An", nickName: "An", sex: 1,
    birthday: "1990-01-02", email: "an@example.invalid", levelName: "Thường", storedValue: [], ...overrides,
  });
  const missing = (name, response, options = {}) => add(batch(`member_missing_${name}`, one, [
    ...returned(A1, [A2]), hk(BY_UID, response), ...(options.more ?? []),
  ], { ...options, members: { [AN]: null } }));
  missing("read_from_hk", hkOk(dto()));
  missing("still_shows_the_card", hkOk(dto({ memberCode: A1.code })));
  missing("without_card_code", hkOk(dto({ memberCode: null })));
  missing("network", NETWORK);
  missing("timeout", TIMEOUT);
  missing("http_error", HTTP_ERROR);
  missing("refused", hkRefused(1001, "Không có thành viên"));
  missing("data_null", hkOk(null));
  missing("data_text", hkOk("uid-an"));
  missing("birthday_number", hkOk(dto({ birthday: 19900102 })));
  missing("other_uid", hkOk(dto({ uid: "uid-khac" })));
  missing("other_shop", hkOk(dto({ items: [{ shopId: OTHER_SHOP, uid: AN }] })));
  missing("refused_with_data", hkOk(dto(), { success: false }));
  // Thẻ đã rảnh từ trước, chưa gửi lệnh gỡ, mà chưa lưu được ở POS.
  add(batch("member_missing_already_free", one, [noHolder(), ...verified([A2]), hk(BY_UID, NETWORK)], { members: { [AN]: null } }));
  add(batch("member_missing_lease_taken", one, [
    ...returned(A1, [A2]), hk(BY_UID, hkOk(dto()), { during: { [jobPath()]: { lease: { token: "luot-khac", expiresAt: NOW + 4 * MINUTE_MS } } } }),
  ], { members: { [AN]: null } }));
  missing("network_then_read", NETWORK, {
    runs: [{}, { advance: 30 * SECOND_MS }], more: [noHolder(), ...verified([A2]), hk(BY_UID, hkOk(dto()))],
  });
}

function returnStateCases(add) {
  for (const state of ["SENDING", "UNKNOWN", "HK_CONFIRMED", "LOCAL_PENDING"]) {
    const name = state.toLowerCase();
    add(batch(`${name}_gone`, [sent(1, A1, state)], [noHolder(), ...verified([A2])]));
    add(batch(`${name}_still_bound`, [sent(1, A1, state)], holder(A1)));
    add(batch(`${name}_not_verified`, [sent(1, A1, state)], [noHolder(), hk(CARDS, NETWORK)]));
  }
  add(batch("unknown_new_owner", [sent(1, A1, "UNKNOWN")], [
    found(A1, { memberAcctId: BINH, memberId: "mid-binh" }), accountOf(A1, { memberAcctId: BINH, memberId: "mid-binh" }),
  ]));
  add(batch("finished_items_untouched", [
    line(1, A1, { state: "COMPLETED", attempts: 1 }), line(2, B1, { state: "ALREADY_FREE" }),
    line(3, C1, { state: "NEEDS_REVIEW", attempts: 6, lastError: "cũ" }), line(4, A2),
  ], returned(A2, []), { members: { [CHI]: null, [BINH]: null } }));
  add(batch("everything_finished", [line(1, A1, { state: "COMPLETED" }), line(2, A2, { state: "ALREADY_FREE" })], []));
  add(batch("no_items", [], []));
  add(batch("only_review_left", [line(1, A1, { state: "NEEDS_REVIEW", lastError: "cũ" }), line(2, A2, { state: "COMPLETED" })], []));
  add(batch("state_not_known", [line(1, A1, { state: "KHAC" })], []));
  add(batch("sent_flag_missing", [without(line(1, A1), "mutationSent")], returned(A1, [A2])));
  add(batch("sent_flag_missing_unknown", [without(sent(1, A1, "UNKNOWN"), "mutationSent")], [noHolder(), ...verified([A2])]));
  add(batch("sent_flag_null_ready", [line(1, A1, { mutationSent: null })], [jw(P.list, NETWORK)]));
}

function returnClaimCases(add) {
  const one = [line(1, A1)];
  const all = returned(A1, [A2]);
  add(batch("job_missing", one, [], { noJob: true }));
  for (const status of ["PAUSED", "COMPLETED", "NEEDS_REVIEW"]) add(batch(`job_${status.toLowerCase()}`, one, [], { job: { status } }));
  add(batch("job_status_not_known", one, all, { job: { status: "KHAC" } }));
  add(batch("lease_active", one, [], { job: { status: "RUNNING", lease: { token: "cu", expiresAt: NOW + 1 } } }));
  add(batch("lease_ends_now", one, all, { job: { status: "RUNNING", lease: { token: "cu", expiresAt: NOW } } }));
  add(batch("lease_expired", one, all, { job: { status: "RUNNING", lease: { token: "cu", expiresAt: NOW - 1 } } }));
  add(batch("lease_without_time", one, all, { job: { lease: { token: "cu" } } }));
  add(batch("lease_missing", one, all, { dropJob: ["lease"] }));
  add(batch("id_short", one, [], { runs: [{ id: JOB.slice(0, 35) }] }));
  add(batch("id_long", one, [], { runs: [{ id: `${JOB}0` }] }));
  add(batch("id_with_slash", one, [], { runs: [{ id: `${JOB.slice(0, 35)}/` }] }));
  add(batch("id_with_newline", one, [], { runs: [{ id: `${JOB}\n` }] }));
  add(batch("id_other_job", one, [], { runs: [{ id: "a".repeat(36) }] }));
}

function returnAccessCases(add) {
  const mixed = [
    line(1, A1), without(sent(2, A2, "UNKNOWN"), "mutationSent"), without(line(3, B1), "mutationSent"),
    line(4, C1, { state: "COMPLETED", attempts: 1 }), line(5, A3, { state: "NEEDS_REVIEW", lastError: "cũ" }),
    sent(6, A4, "LOCAL_PENDING"),
  ];
  for (const [name, uid] of Object.entries({ no_permission: "user-2", other_store: "user-3", suspended: "user-9", missing: "user-none" })) {
    add(batch(`access_${name}`, mixed, [], { job: { createdBy: uid } }));
  }
  add(batch("access_job_of_other_store", mixed, [], { job: { warehouseId: OTHER_WAREHOUSE } }));
  add(batch("shop_other", mixed, [], { job: { shopId: OTHER_SHOP } }));
  add(batch("shop_text", mixed, [], { job: { shopId: "101" } }));
  add(batch("shop_not_configured", mixed, [], { shopId: null }));
}

function returnLockCases(add) {
  const one = [line(1, A1)];
  const all = returned(A1, [A2]);
  const locks = {
    other_job: { kind: "RETURN", jobId: "22222222-2222-4333-8444-555555555555", operationId: op(1), token: "cu" },
    other_operation: { kind: "RETURN", jobId: JOB, operationId: op(2), token: "cu" },
    issue_running: { kind: "ISSUE", token: "cu", expiresAt: NOW + 1 },
    recovery: { kind: "RETURN", recoveryId: "a".repeat(64), token: "a".repeat(64) },
    issue_text_time: { kind: "ISSUE", token: "cu", expiresAt: String(NOW + 1) },
  };
  for (const [name, lock] of Object.entries(locks)) {
    add(batch(`card_lock_${name}`, one, [], { set: { [cardLockPath(A1.code)]: lock } }));
    add(batch(`account_lock_${name}`, one, [], { set: { [accountLockPath(AN)]: lock } }));
  }
  const open = {
    same_operation: { kind: "RETURN", jobId: JOB, operationId: op(1), token: "cu" },
    issue_finished: { kind: "ISSUE", token: "cu", expiresAt: NOW },
    without_time: { kind: "ISSUE", token: "cu" },
  };
  for (const [name, lock] of Object.entries(open)) {
    add(batch(`locks_${name}`, one, all, { set: { [cardLockPath(A1.code)]: lock, [accountLockPath(AN)]: lock } }));
  }
  const profile = (name, overrides, steps = []) => add(batch(`scope_${name}`, one, steps, { members: { [AN]: member(AN, [A1, A2], overrides) } }));
  profile("other_shop", { shopId: OTHER_SHOP });
  profile("shop_text", { shopId: "101" });
  profile("other_store", { warehouseId: OTHER_WAREHOUSE });
  profile("other_store_flag_text", { warehouseId: OTHER_WAREHOUSE, hkImportUnassigned: "true" });
  profile("other_store_unassigned", { warehouseId: OTHER_WAREHOUSE, hkImportUnassigned: true }, all);
  profile("syncing", { syncLease: { token: "cu", expiresAt: iso(NOW + 1) } });
  profile("sync_ends_now", { syncLease: { token: "cu", expiresAt: iso(NOW) } }, all);
  profile("sync_lease_null", { syncLease: null }, all);
  add(batch("busy_then_free", one, all, {
    set: { [accountLockPath(AN)]: { kind: "ISSUE", token: "cu", expiresAt: NOW + 20 * SECOND_MS } }, runs: [{}, { advance: 30 * SECOND_MS }],
  }));
}

function returnReadCases(add) {
  const one = [line(1, A1)];
  const lists = {
    network: NETWORK, timeout: TIMEOUT, http_error: HTTP_ERROR, not_json: NOT_JSON, refused: jwRefused("Cửa hàng tạm khóa"),
    refused_blank: jwRefused("  "), data_null: jwOk(null), data_object: jwOk({ items: [] }), null: reply(200, "null", "OK"),
    two_others: jwOk([entry(A2), entry(B1)]), row_text: jwOk(["x"]), uid_number: jwOk([entry(A1, { memberAcctId: 5 })]),
  };
  for (const [name, response] of Object.entries(lists)) add(batch(`owner_list_${name}`, one, [jw(P.list, response)]));
  const details = {
    network: NETWORK, refused: jwRefused("Không đọc được"), data_null: jwOk(null),
    other_shop: jwOk(accountData(A1, { shopId: OTHER_SHOP })), no_cards: jwOk(accountData(A1, { memberCardOutputs: null })),
    other_card: jwOk(accountData(A1, { memberCardOutputs: [cardOutput(A2)] })),
    chip_number: jwOk(accountData(A1, { memberCardOutputs: [cardOutput(A1, { icCard: 411223344 })] })),
    mid_blank: jwOk(accountData(A1, { memberId: "" })), no_link: jwOk(accountData(A1, { memberCardOutputs: [cardOutput(A1, { memberCardId: null })] })),
    visitor: jwOk(accountData(A1, { memberLevelType: 2 })),
  };
  for (const [name, response] of Object.entries(details)) add(batch(`owner_details_${name}`, one, [found(A1), jw(P.details, response)]));
  const changed = {
    uid: [found(A1, { memberAcctId: BINH }), accountOf(A1, { memberAcctId: BINH })],
    mid: [found(A1), accountOf(A1, { memberId: "mid-khac" })],
    chip: [found(A1), accountOf(A1, { memberCardOutputs: [cardOutput(A1, { icCard: "FFFFFFFFFFFFFFFF" })] })],
    link: [found(A1), accountOf(A1, { memberCardOutputs: [cardOutput(A1, { memberCardId: "link-moi" })] })],
  };
  for (const [name, steps] of Object.entries(changed)) add(batch(`owner_changed_${name}`, one, steps));
  add(batch("owner_selected_among_two", one, [
    jw(P.list, jwOk([entry(B1), entry(A1)])), accountOf(A1), unbind(), ...verified([A2]),
  ]));
  add(batch("owner_read_after_new_login", one, [
    jw(P.list, reply(401, "", "Unauthorized")), ...login(), ...returned(A1, [A2]),
  ]));
}

function returnSendCases(add) {
  const one = [line(1, A1)];
  const answers = {
    refused: jwRefused("Thẻ đang ở trong máy chơi"), refused_blank: jwRefused(""), refused_msg_number: jwRefused(42),
    not_found_text: NO_HOLDER, network: NETWORK, timeout: TIMEOUT, http_error: HTTP_ERROR, not_json: NOT_JSON, null: reply(200, "null", "OK"),
    success_text: raw({ success: "true", data: null }),
  };
  for (const [name, response] of Object.entries(answers)) add(batch(`send_${name}`, one, [...holder(A1), unbind(response)]));
  add(batch("send_login_expired", one, [
    ...holder(A1), unbind(reply(401, "", "Unauthorized")), ...login(), unbind(), ...verified([A2]),
  ]));
  add(batch("send_login_expired_twice", one, [
    ...holder(A1), unbind(reply(401, "", "Unauthorized")), ...login(), unbind(reply(401, "", "Unauthorized")),
  ]));
  // Mất câu trả lời: lượt sau chỉ đối chiếu, không gửi lại.
  const lost = [...holder(A1), unbind(TIMEOUT)];
  const later = [{}, { advance: 30 * SECOND_MS }];
  add(batch("lost_then_gone", one, [...lost, noHolder(), ...verified([A2])], { runs: later }));
  add(batch("lost_then_still_bound", one, [...lost, ...holder(A1)], { runs: later }));
  add(batch("lost_twice_then_gone", one, [...lost, jw(P.list, NETWORK), noHolder(), ...verified([A2])], {
    runs: [...later, { advance: MINUTE_MS }],
  }));
  add(batch("first_refused_second_done", [line(1, A1), line(2, B1)], [...holder(A1), unbind(jwRefused("Không gỡ được")), ...returned(B1)]));
  add(batch("first_lost_second_done", [line(1, A1), line(2, B1)], [...lost, ...returned(B1)]));
}

function returnVerifyCases(add) {
  const one = [line(1, A1)];
  const checks = {
    cards_network: [hk(CARDS, NETWORK)], cards_timeout: [hk(CARDS, TIMEOUT)], cards_http_error: [hk(CARDS, HTTP_ERROR)],
    cards_refused: [hk(CARDS, hkRefused(1001, "Lỗi"))], cards_null: [hk(CARDS, hkOk(null))], cards_body_null: [hk(CARDS, reply(200, "null", "OK"))],
    cards_row_null: [hk(CARDS, hkOk([null]))], cards_still_there: [cardsLeft([A2, A1])],
    success_missing: [hk(CARDS, raw({ data: [] }))],
    new_owner: [cardsLeft([A2]), found(A1, { memberAcctId: BINH }), accountOf(A1, { memberAcctId: BINH, memberId: "mid-binh" })],
    list_network: [cardsLeft([A2]), jw(P.list, NETWORK)], list_two: [cardsLeft([A2]), jw(P.list, jwOk([entry(A2), entry(B1)]))],
    check_refused: [cardsLeft([A2]), noHolder(), jw(P.check, jwRefused("Thẻ không hợp lệ"))],
    check_network: [cardsLeft([A2]), noHolder(), jw(P.check, NETWORK)],
  };
  for (const [name, steps] of Object.entries(checks)) {
    add(batch(`verify_${name}`, one, [...holder(A1), unbind(), ...steps]));
    add(batch(`verify_free_${name}`, one, [noHolder(), ...steps]));
  }
  add(batch("verify_failed_then_done", one, [...holder(A1), unbind(), hk(CARDS, NETWORK), noHolder(), ...verified([A2])], {
    runs: [{}, { advance: 30 * SECOND_MS }],
  }));
}

function returnAttemptCases(add) {
  const failing = [jw(P.list, NETWORK)];
  for (const count of [1, 2, 3, 4, 5, 6, 9]) add(batch(`attempts_${count}_fails`, [line(1, A1, { attempts: count, lastError: "cũ" })], failing));
  add(batch("attempts_5_succeeds", [line(1, A1, { attempts: 5, lastError: "cũ" })], returned(A1, [A2])));
  add(batch("attempts_5_unknown", [sent(1, A1, "UNKNOWN", { attempts: 5 })], failing));
  add(batch("attempts_two_items", [line(1, A1, { attempts: 1 }), line(2, B1, { attempts: 3 })], [...failing, ...failing]));
  // Bốn thẻ, ba thẻ đầu lỗi: hẹn theo thẻ lỗi nhiều nhất, thẻ thứ tư chưa đụng tới.
  add(batch("three_fail_fourth_waits", [line(1, A1), line(2, A2), line(3, A3), line(4, A4)], [...failing, ...failing, ...failing], {
    members: { [AN]: member(AN, [A1, A2, A3, A4]) },
  }));
  add(batch("old_error_on_untouched_item", [line(1, A1), line(2, A2), line(3, A3), line(4, A4, { attempts: 3, lastError: "cũ" })], [
    ...returned(A1, [A2, A3, A4]), ...returned(A2, [A3, A4]), ...returned(A3, [A4]),
  ], { members: { [AN]: member(AN, [A1, A2, A3, A4]) } }));
  add(batch("fails_until_review", [line(1, A1)], [...failing, ...failing, ...failing, ...failing, ...failing, ...failing], {
    runs: [{}, ...[30, 60, 120, 240, 300, 300].map((seconds) => ({ advance: seconds * SECOND_MS }))],
  }));
}

function returnTimeCases(add) {
  const three = [line(1, A1), line(2, A2), line(3, B1)];
  const slow = (seconds, ms = 0) => [found(A1, {}, { advance: seconds * SECOND_MS + ms }), accountOf(A1), unbind(), ...verified([A2])];
  add(batch("exactly_140_seconds", three, [...slow(140), ...returned(A2), ...returned(B1)]));
  add(batch("over_140_seconds", three, slow(140, 1)));
  add(batch("over_140_seconds_then_rest", three, [...slow(141), ...returned(A2), ...returned(B1)], { runs: [{}, { advance: 2 * SECOND_MS }] }));
  add(batch("over_140_seconds_failed", three, [jw(P.list, NETWORK, { advance: 141 * SECOND_MS })]));
}

function returnInterleavingCases(add) {
  const one = [line(1, A1)];
  const two = [line(1, A1), line(2, B1)];
  const paused = { during: { [jobPath()]: { status: "PAUSED", updatedAt: iso(NOW) } } };
  const taken = { during: { [jobPath()]: { lease: { token: "luot-khac", expiresAt: NOW + 4 * MINUTE_MS } } } };
  add(batch("paused_during_first_read", one, [found(A1, {}, paused), accountOf(A1)]));
  add(batch("paused_during_first_read_free", one, [noHolder(paused), ...verified([A2])]));
  add(batch("paused_during_send", two, [...holder(A1), unbind(undefined, paused), ...verified([A2])]));
  add(batch("paused_during_last_check", two, [...holder(A1), unbind(), cardsLeft([A2]), noHolder(), free(paused)]));
  add(batch("paused_after_failure", two, [jw(P.list, NETWORK, paused)]));
  add(batch("paused_then_resumed", two, [...holder(A1), unbind(undefined, paused), ...verified([A2]), ...returned(B1)], {
    runs: [{}, {}, { during: { [jobPath()]: { status: "QUEUED" } } }],
  }));
  add(batch("lease_taken_during_first_read", two, [found(A1, {}, taken), accountOf(A1)]));
  add(batch("lease_taken_during_failed_read", two, [jw(P.list, NETWORK, taken)]));
  add(batch("lease_taken_during_send", two, [...holder(A1), unbind(undefined, taken), ...verified([A2])]));
  add(batch("lease_taken_during_member_read", one, [...returned(A1, [A2]), hk(BY_UID, NETWORK, taken)], { members: { [AN]: null } }));
  add(batch("lease_cleared_during_send", one, [
    ...holder(A1), unbind(undefined, { during: { [jobPath()]: { lease: null } } }), ...verified([A2]),
  ]));
  add(batch("job_deleted_during_first_read", one, [found(A1, {}, { during: { [jobPath()]: null } }), accountOf(A1)]));
  const lock = { kind: "RETURN", jobId: "22222222-2222-4333-8444-555555555555", operationId: op(9), token: "luot-khac" };
  const atEnd = (name, during, more = []) => add(batch(name, one, [...holder(A1), unbind(), cardsLeft([A2]), noHolder(), free({ during }), ...more]));
  add(batch("card_lock_taken_during_failed_read", one, [jw(P.list, NETWORK, { during: { [cardLockPath(A1.code)]: lock } })]));
  atEnd("card_lock_deleted_at_end", { [cardLockPath(A1.code)]: null });
  atEnd("card_lock_taken_at_end", { [cardLockPath(A1.code)]: lock });
  atEnd("account_lock_deleted_at_end", { [accountLockPath(AN)]: null });
  atEnd("account_lock_taken_at_end", { [accountLockPath(AN)]: lock });
  atEnd("primary_changed_at_end", { [memberPath(AN)]: { memberCode: A3.code } });
  atEnd("mark_changed_at_end", { [shardPath(AN)]: shard(AN, "a".repeat(64)) });
  const imported = listRow(AN, [A2]);
  atEnd("imported_again_at_end", {
    [memberPath(AN)]: { hkSnapshot: imported, hkImportHash: importHash(imported) }, [shardPath(AN)]: shard(AN, importHash(imported)),
  });
  atEnd("member_deleted_at_end", { [memberPath(AN)]: null }, [hk(BY_UID, NETWORK)]);
  const nested = (minutes) => ({ nested: { kind: "return", id: JOB, advance: minutes * MINUTE_MS } });
  add(batch("two_runs_at_once", one, [...holder(A1), unbind(undefined, nested(0)), ...verified([A2])]));
  add(batch("second_run_too_early", one, [...holder(A1), unbind(undefined, nested(3)), ...verified([A2])]));
  // Lượt đầu treo quá 4 phút: lượt sau giành khóa, chỉ đối chiếu, không gửi lại; lượt đầu về thì không ghi được.
  add(batch("second_run_takes_over_gone", one, [
    ...holder(A1), unbind(undefined, nested(5)), noHolder(), ...verified([A2]), ...verified([A2]),
  ]));
  add(batch("second_run_takes_over_still_bound", one, [
    ...holder(A1), unbind(undefined, nested(5)), ...holder(A1), ...verified([A2]),
  ]));
  add(batch("second_run_takes_over_before_send", one, [
    found(A1, {}, nested(5)), ...returned(A1, [A2]), accountOf(A1),
  ]));
}

// ---------- Khôi phục thẻ đối tác ----------

const PCARD = { uid: GIANG, code: "PCARD-0001", chip: "A1B2C3D4E5F60708" };
const RID = sha256(`${SHOP}:${PCARD.code}`);
const recoveryPath = (id = RID) => `pos_partner_card_recoveries/${id}`;
const recoveryLock = { kind: "RETURN", recoveryId: RID, token: RID };
const SERIAL = "DSN-0001";
const JW_ORDER = "JW-ORD-0001";
const requestKey = (target) => sha256(target).slice(0, 24);
/** Dấu trong nhật ký của lệnh gắn đúng thẻ này. */
const CONFIRM_HASH = sha256(JSON.stringify({
  memberAcctId: GIANG, cardInfoList: [{ memberICCard: PCARD.chip, memberCode: PCARD.code, dynamicSerialNo: SERIAL }],
}));

/** Yêu cầu khôi phục nhân viên vừa xác nhận, như `confirmPartnerCardRecovery` ghi. */
const recovery = (overrides = {}) => ({
  schemaVersion: 1, shopId: SHOP, memberCode: PCARD.code, cardUuid: PCARD.chip, uid: GIANG, mid: "MID-GIANG",
  phone: PEOPLE[GIANG].phone, fullName: PEOPLE[GIANG].fullName, creationWarehouseId: WAREHOUSE,
  history: [
    { label: "Nhập danh sách thẻ đối tác", at: "2026-11-15T02:00:00.000Z" }, { label: "Xác nhận khôi phục tại quầy", at: OPAQUE },
  ],
  state: "QUEUED", requestedBy: "user-1", warehouseId: WAREHOUSE, deviceId: "device-1", error: null, updatedAt: OPAQUE, ...overrides,
});
const giang = (overrides = {}) => member(GIANG, [], {
  hkSnapshot: listRow(GIANG, [], { isEnabled: false }), hkImportHash: importHash(listRow(GIANG, [], { isEnabled: false })),
  warehouseId: "hk-shop-101", hkImportUnassigned: true, createdBy: "hk-member-import", ...overrides,
});

function restore(name, steps, options = {}) {
  const profile = options.member === undefined ? giang() : options.member;
  const set = {
    [recoveryPath()]: without(recovery(options.recovery), ...(options.dropRecovery ?? [])),
    [cardLockPath(PCARD.code)]: recoveryLock, [accountLockPath(GIANG)]: recoveryLock,
    ...(profile === null ? {} : { [memberPath(GIANG)]: profile }),
    [shardPath(GIANG)]: shard(GIANG, profile?.hkImportHash ?? "e".repeat(64)),
  };
  for (const [documentPath, data] of Object.entries(options.set ?? {})) {
    if (data === null) delete set[documentPath];
    else set[documentPath] = data;
  }
  return {
    name: `recovery_${name}`, base: "main", set, shopId: options.shopId === undefined ? SHOP : options.shopId,
    jwCache: options.jwCache ?? "warm", runs: (options.runs ?? [{}]).map((run) => ({ kind: "recovery", id: RID, advance: 0, ...run })), steps,
  };
}

const BALANCES = { nativeCoin1: 10, giveCoin1: 5, coinBal2: 35, integral: 0, storeExtend01: 2, money: 12.5 };
const ATTACHED = [{ memberCode: PCARD.code, icCard: PCARD.chip, memberCardId: "link-giang-1" }];
const ownerData = (overrides = {}) => ({
  memberAcctId: GIANG, memberId: "MID-GIANG", shopId: SHOP, isEnabled: true, memberLevelId: "level-1", memberLevelType: 1,
  realName: PEOPLE[GIANG].fullName, phone: PEOPLE[GIANG].phone, memberCardOutputs: [], ...BALANCES, ...overrides,
});
const details = (overrides = {}, extra = {}) => jw(P.details, jwOk(ownerData(overrides)), extra);
const off = (overrides = {}, extra = {}) => details({ isEnabled: false, ...overrides }, extra);
const on = details;
const attached = (overrides = {}, extra = {}) => details({ memberCardOutputs: ATTACHED, ...overrides }, extra);
const check = (data = SERIAL, extra = {}) => jw(P.check, jwOk(data), extra);
const takeInfo = (surplusQty = 1, overrides = {}, extra = {}) =>
  jw(P.info, jwOk({ maxReceiveCard: 3, takeCardNum: 1, surplusQty, ...overrides }), extra);
const deposit = (overrides = {}) => jw(P.deposit, jwOk([{ storeCategory: 1, amount: 0, ...overrides }]));
const switchOn = (response = hkOk(true, { msg: "Đã bật" }), extra = {}) => hk(SWITCH, response, extra);
const confirm = (response = jwOk(null, { msg: "Cấp thẻ thành công" }), extra = {}) => jw(P.confirm, response, extra);
const memberRow = (overrides = {}) => listRow(GIANG, [PCARD], overrides);
const memberList = (rows = [memberRow()], extra = {}, more = {}) =>
  hk(LIST, hkOk(rows, { page: 1, limit: 1000, totalPage: 1, totalRecord: rows.length, ...more }), extra);
const saleItem = { goodsId: "card-item-1", goodsName: "Thẻ thành viên", price: 0, taxRate: 8 };
const saleItems = () => jw(P.items, jwOk([saleItem]));
const orderCreated = () => jw(P.create, jwOk(JW_ORDER));
const cardSold = (response = jwOk(null)) => jw(P.buycard, response);
const methods = () => jw(P.methods, jwOk([
  { methodId: "pm-card", methodCode: "BankCardPaymentExecutor" }, { methodId: "pm-cash", methodCode: "CashPaymentExecutor" },
]));
const paid = (response = jwOk(null)) => jw(P.pay, response);
const refreshed = (status = 3) => jw(P.refresh, jwOk({ orderNumber: JW_ORDER, status }));
const completed = (response = jwOk(null)) => jw(P.complete, response);
const canceled = (response = jwOk(null)) => jw(P.cancel, response);
/** Mua thẻ 0 đ khi hết suất nhận thẻ. */
const purchase = () => [deposit(), saleItems(), orderCreated(), cardSold(), methods(), paid(), refreshed(), completed()];

/** Bật tài khoản rồi gắn thẻ, còn suất nhận thẻ. */
const START = () => [off(), check(), takeInfo(), switchOn()];
const ATTACH = () => [on(), check(), takeInfo(), confirm()];
const FULL = () => [...START(), ...ATTACH(), attached(), memberList()];
/** Hết suất nhận thẻ: tới hết bước mua. */
const START_NO_SLOT = () => [off(), check(), takeInfo(0), deposit(), switchOn()];
const BUY = () => [on(), check(), takeInfo(0), ...purchase()];
const AGAIN = { during: { [recoveryPath()]: { state: "QUEUED", error: null } }, advance: MINUTE_MS };

function recoverySuccessCases(add) {
  add(restore("enable_and_attach", FULL()));
  add(restore("already_enabled", [on(), check(), takeInfo(), ...ATTACH(), attached(), memberList()]));
  add(restore("already_attached_and_enabled", [attached(), attached(), attached(), memberList()]));
  add(restore("attached_but_disabled", [attached({ isEnabled: false }), switchOn(), attached(), attached(), memberList()]));
  add(restore("buy_a_free_card_attached", [...START_NO_SLOT(), ...BUY(), attached(), attached(), memberList()]));
  add(restore("buy_a_free_card_then_attach", [...START_NO_SLOT(), ...BUY(), on(), confirm(), attached(), memberList()]));
  add(restore("without_serial", [...START(), on(), check(null), takeInfo(), confirm(), attached(), memberList()]));
  add(restore("serial_blank", [...START(), on(), check(""), takeInfo(), confirm(), attached(), memberList()]));
  add(restore("serial_number", [...START(), on(), check(77), takeInfo(), confirm(), attached(), memberList()]));
  add(restore("no_card_limit", [
    off(), check(), takeInfo(1, { maxReceiveCard: 0, takeCardNum: 9 }), switchOn(), on(), check(),
    takeInfo(1, { maxReceiveCard: null, takeCardNum: 9 }), confirm(), attached(), memberList(),
  ]));
  add(restore("by_admin", FULL(), { recovery: { requestedBy: "user-4" } }));
  add(restore("cold_login", [jw(P.managerLogin, jwOk({ token: "jw-manager-cold" })), ...login("jw-cashier-cold"), ...FULL()], { jwCache: "cold" }));
  add(restore("login_expires_at_attach", [
    ...START(), on(), check(), takeInfo(), confirm(reply(401, "", "Unauthorized")), ...login(), confirm(), attached(), memberList(),
  ]));
  add(restore("running_with_expired_lease", FULL(), { recovery: { state: "RUNNING", lease: { token: "cu", expiresAt: NOW - 1 } } }));
  add(restore("lease_ends_now", FULL(), { recovery: { state: "RUNNING", lease: { token: "cu", expiresAt: NOW } } }));
  add(restore("lease_null", FULL(), { recovery: { lease: null } }));
  add(restore("old_error_cleared", FULL(), { recovery: { error: "Không gắn được" } }));
  add(restore("phone_changed_at_hk", [...START(), ...ATTACH(), attached({ phone: 900000099 }), memberList([memberRow({ phone: "0900000099" })])]));
}

function recoveryClaimCases(add) {
  for (const state of ["AVAILABLE", "NEEDS_REVIEW", "COMPLETED"]) add(restore(`state_${state.toLowerCase()}`, [], { recovery: { state } }));
  add(restore("missing", [], { set: { [recoveryPath()]: null } }));
  add(restore("lease_active", [], { recovery: { state: "RUNNING", lease: { token: "cu", expiresAt: NOW + 1 } } }));
  add(restore("id_short", [], { runs: [{ id: RID.slice(1) }] }));
  add(restore("id_upper", [], { runs: [{ id: RID.toUpperCase() }] }));
  add(restore("id_with_newline", [], { runs: [{ id: `${RID}\n` }] }));
}

function recoveryAccessCases(add) {
  for (const [name, uid] of Object.entries({
    no_permission: "user-2", other_store: "user-3", return_only: "user-5", suspended: "user-9", missing: "user-none",
  })) add(restore(`access_${name}`, [], { recovery: { requestedBy: uid } }));
  add(restore("access_other_store_of_request", [], { recovery: { warehouseId: OTHER_WAREHOUSE } }));
  add(restore("shop_other", [], { recovery: { shopId: OTHER_SHOP } }));
  add(restore("shop_not_configured", [], { shopId: null }));
  const lock = (name, data) => add(restore(`locks_${name}`, [], { set: data }));
  lock("card_missing", { [cardLockPath(PCARD.code)]: null });
  lock("account_missing", { [accountLockPath(GIANG)]: null });
  lock("card_other", { [cardLockPath(PCARD.code)]: { kind: "ISSUE", token: "cu", expiresAt: NOW - 1 } });
  lock("account_other", { [accountLockPath(GIANG)]: { ...recoveryLock, recoveryId: "a".repeat(64) } });
}

function recoveryOwnerCases(add) {
  const first = {
    network: NETWORK, timeout: TIMEOUT, http_error: HTTP_ERROR, refused: jwRefused("Không đọc được tài khoản"), not_json: NOT_JSON,
    data_null: jwOk(null), data_missing: raw({ success: true }), data_text: jwOk("x"),
    other_uid: jwOk(ownerData({ memberAcctId: BINH })), other_mid: jwOk(ownerData({ memberId: "mid-khac" })),
    other_shop: jwOk(ownerData({ shopId: OTHER_SHOP })), visitor: jwOk(ownerData({ memberLevelType: 2 })),
    cards_missing: jwOk(ownerData({ memberCardOutputs: null })), enabled_missing: jwOk(ownerData({ isEnabled: null })),
    other_card: jwOk(ownerData({ memberCardOutputs: [cardOutput(A1)] })),
    other_chip: jwOk(ownerData({ memberCardOutputs: [{ memberCode: PCARD.code, icCard: "FFFFFFFF" }] })),
    card_null: jwOk(ownerData({ memberCardOutputs: [null] })), chip_missing: jwOk(ownerData({ memberCardOutputs: [{ memberCode: PCARD.code }] })),
    chip_number: jwOk(ownerData({ memberCardOutputs: [{ memberCode: PCARD.code, icCard: 5 }] })),
  };
  for (const [name, response] of Object.entries(first)) add(restore(`read_${name}`, [jw(P.details, response)]));
  add(restore("shop_and_level_as_text", [
    off({ shopId: "101", memberLevelType: "1" }), check(), takeInfo(), switchOn(), ...ATTACH(), attached(), memberList(),
  ]));
}

function recoveryAvailabilityCases(add) {
  add(restore("check_refused", [off(), jw(P.check, jwRefused("Thẻ đã có chủ"))]));
  add(restore("check_network", [off(), jw(P.check, NETWORK)]));
  const infos = {
    null: jwOk(null), text: jwOk("x"), array: jwOk([]), surplus_text: jwOk({ surplusQty: "1" }), surplus_missing: jwOk({ maxReceiveCard: 3, takeCardNum: 0 }),
    surplus_negative: jwOk({ surplusQty: -1 }), network: NETWORK, limit_reached: jwOk({ maxReceiveCard: 1, takeCardNum: 1, surplusQty: 1 }),
    limit_reached_text: jwOk({ maxReceiveCard: "2", takeCardNum: "2", surplusQty: 0 }),
  };
  for (const [name, response] of Object.entries(infos)) {
    add(restore(`info_${name}`, [off(), check(), jw(P.info, response)]));
    add(restore(`attach_info_${name}`, [...START(), on(), check(), jw(P.info, response)]));
  }
  add(restore("surplus_half", [off(), check(), takeInfo(0.5), switchOn(), on(), check(), takeInfo(0.5), confirm(), attached(), memberList()]));
  const configs = {
    null: jwOk(null), empty: jwOk([]), two: jwOk([{ storeCategory: 1, amount: 0 }, { storeCategory: 1, amount: 0 }]),
    not_free: jwOk([{ storeCategory: 1, amount: 50000 }]), amount_missing: jwOk([{ storeCategory: 1 }]), other_category: jwOk([{ storeCategory: 2, amount: 0 }]),
    row_null: jwOk([null]), refused: jwRefused("Không đọc được giá"),
  };
  for (const [name, response] of Object.entries(configs)) {
    add(restore(`deposit_${name}`, [off(), check(), takeInfo(0), jw(P.deposit, response)]));
    add(restore(`buy_deposit_${name}`, [...START_NO_SLOT(), on(), check(), takeInfo(0), jw(P.deposit, response)]));
  }
  add(restore("deposit_as_text", [
    off(), check(), takeInfo(0), deposit({ amount: "0", storeCategory: "1" }), switchOn(), on(), check(), takeInfo(0),
    deposit({ amount: "0", storeCategory: "1" }), ...purchase().slice(1), attached(), attached(), memberList(),
  ]));
  add(restore("amount_null_is_free", [off(), check(), takeInfo(0), deposit({ amount: null }), switchOn(), ...BUY(), attached(), attached(), memberList()]));
}

function recoveryEnableCases(add) {
  const answers = {
    refused: hkRefused(1001, "Không bật được"), refused_blank: hkRefused(1001, ""), refused_msg_number: hkRefused(1001, 42),
    refused_msg_missing: raw({ success: false }), success_text: hkOk(true, { success: "true" }), success_text_with_msg: hkOk(true, { success: 1, msg: "Đã bật" }),
    http_error_json: reply(500, JSON.stringify({ success: false, msg: "Lỗi máy chủ" }), "Internal Server Error"),
    http_error_success: reply(500, JSON.stringify({ success: true, msg: "" }), "Internal Server Error"),
    http_error_text: HTTP_ERROR, not_json: NOT_JSON, null: reply(200, "null", "OK"), network: NETWORK, timeout: TIMEOUT,
    http_error_null: reply(500, "null", "Internal Server Error"),
  };
  for (const [name, response] of Object.entries(answers)) add(restore(`enable_${name}`, [off(), check(), takeInfo(), switchOn(response)]));
  add(restore("still_disabled_after_switch", [...START(), off()]));
  add(restore("owner_changed_after_switch", [...START(), on({ memberId: "mid-khac" })]));
  add(restore("attached_by_someone_after_switch", [...START(), attached(), attached(), memberList()]));
}

function recoveryAttachCases(add) {
  add(restore("attach_check_refused", [...START(), on(), jw(P.check, jwRefused("Thẻ vừa có chủ"))]));
  const answers = {
    refused: jwRefused("Không gắn được"), refused_blank: jwRefused(" "), network: NETWORK, timeout: TIMEOUT, http_error: HTTP_ERROR, not_json: NOT_JSON,
  };
  for (const [name, response] of Object.entries(answers)) add(restore(`attach_${name}`, [...START(), on(), check(), takeInfo(), confirm(response)]));
  add(restore("attach_not_seen", [...START(), ...ATTACH(), on()]));
  add(restore("attach_then_disabled", [...START(), ...ATTACH(), attached({ isEnabled: false })]));
  add(restore("attach_verify_network", [...START(), ...ATTACH(), jw(P.details, NETWORK)]));
  add(restore("attach_other_card_too", [...START(), ...ATTACH(), attached({ memberCardOutputs: [...ATTACHED, cardOutput(A1)] })]));
  add(restore("level_missing", [...START_NO_SLOT(), on({ memberLevelId: null }), check(), takeInfo(0)]));
  add(restore("level_number", [...START_NO_SLOT(), on({ memberLevelId: 3 }), check(), takeInfo(0)]));
  const start = () => [...START_NO_SLOT(), on(), check(), takeInfo(0), deposit()];
  add(restore("buy_items_two", [...start(), jw(P.items, jwOk([saleItem, saleItem]))]));
  add(restore("buy_order_missing", [...start(), saleItems(), jw(P.create, jwOk(null))]));
  add(restore("buy_order_network", [...start(), saleItems(), jw(P.create, NETWORK)]));
  add(restore("buy_card_refused", [...start(), saleItems(), orderCreated(), cardSold(jwRefused("Không bán được thẻ")), canceled()]));
  add(restore("buy_card_refused_cancel_fails", [...start(), saleItems(), orderCreated(), cardSold(jwRefused("Không bán được thẻ")), canceled(NETWORK)]));
  // Lệnh hủy cũng qua nhật ký: đã dùng cho đơn khác thì không gửi, và câu lỗi vẫn là của bước mua.
  add(restore("buy_card_refused_cancel_used_before", [...start(), saleItems(), orderCreated(), cardSold(jwRefused("Không bán được thẻ"))], {
    recovery: { requests: { [requestKey(P.cancel)]: { hash: "x", state: "DONE", response: { success: true } } } },
  }));
  add(restore("buy_no_cash_method", [...start(), saleItems(), orderCreated(), cardSold(), jw(P.methods, jwOk([])), canceled()]));
  add(restore("buy_pay_network", [...start(), saleItems(), orderCreated(), cardSold(), methods(), paid(NETWORK), canceled()]));
  add(restore("buy_not_paid", [...start(), saleItems(), orderCreated(), cardSold(), methods(), paid(), refreshed(1), canceled()]));
  add(restore("buy_complete_refused", [
    ...start(), saleItems(), orderCreated(), cardSold(), methods(), paid(), refreshed(), completed(jwRefused("Đơn đã khóa")), canceled(),
  ]));
  add(restore("buy_then_read_network", [...START_NO_SLOT(), ...BUY(), jw(P.details, NETWORK)]));
}

function recoveryBalanceCases(add) {
  const done = (before, after) => [off(before), check(), takeInfo(), switchOn(), ...ATTACH(), attached(after)];
  const none = Object.fromEntries(Object.keys(BALANCES).map((key) => [key, undefined]));
  add(restore("balance_changed", done({}, { coinBal2: 36 })));
  add(restore("balance_field_appears", done({}, { lottery: 0 })));
  add(restore("balance_field_lost", done({}, { money: undefined })));
  add(restore("balance_text_now", done({}, { coinBal2: "35" })));
  add(restore("balance_null_now", done({}, { integral: null })));
  add(restore("balance_same_number", [...done({ money: 0 }, { money: -0 }), memberList()]));
  add(restore("balance_none", [...done(none, none), memberList()]));
  add(restore("balance_every_field", [...done(...Array(2).fill(Object.fromEntries([
    "money", "storeExtend05", "storeExtend04", "storeExtend03", "storeExtend02", "storeExtend01", "timeCoinBal1", "timePointValue",
    "blueLottery", "lottery", "integral", "coinBal2", "giveCoin1B", "giveCoin1A", "giveCoin1", "nativeCoin1",
  ].map((key, index) => [key, index]))) ), memberList()]));
  // Lượt sau đọc số dư ban đầu từ Firestore. JPOS so chuỗi JSON, nên phụ thuộc thứ tự trường Firestore trả về: emulator giữ
  // thứ tự lúc ghi; Firestore thật xếp theo tên khóa, có thể báo nhầm "Số dư đã thay đổi". Backend so từng trường.
  add(restore("balance_kept_from_before", [on(), check(), takeInfo(), ...ATTACH(), attached(), memberList()], { recovery: { balanceBefore: BALANCES } }));
  const only = { ...none, coinBal2: 35 };
  add(restore("balance_kept_one_field", [on(only), check(), takeInfo(), on(only), check(), takeInfo(), confirm(), attached(only), memberList()], {
    recovery: { balanceBefore: { coinBal2: 35 } },
  }));
  add(restore("balance_kept_two_in_order", [
    ...[on, on].flatMap((read) => [read({ ...only, integral: 1 }), check(), takeInfo()]), confirm(), attached({ ...only, integral: 1 }), memberList(),
  ], { recovery: { balanceBefore: { coinBal2: 35, integral: 1 } } }));
  add(restore("balance_kept_other_value", [on(only), check(), takeInfo(), on(only), check(), takeInfo(), confirm(), attached(only)], {
    recovery: { balanceBefore: { coinBal2: 34 } },
  }));
  add(restore("balance_kept_empty", [...done(none, none), memberList()], { recovery: { balanceBefore: {} } }));
  add(restore("balance_kept_null", FULL(), { recovery: { balanceBefore: null } }));
}

function recoverySnapshotCases(add) {
  const list = (name, step) => add(restore(`list_${name}`, [...START(), ...ATTACH(), attached(), step]));
  const answers = {
    network: NETWORK, timeout: TIMEOUT, http_error: HTTP_ERROR, http_error_json: reply(500, JSON.stringify({ success: true, data: [memberRow()] })),
    not_json: NOT_JSON, null: reply(200, "null", "OK"), refused: hkRefused(1001, "Lỗi"), refused_with_rows: hkRefused(1001, "Lỗi", { data: [memberRow()] }),
    success_text: hkOk([memberRow()], { success: "true" }), data_null: hkOk(null), data_empty: hkOk([]), data_object: hkOk({}), row_null: hkOk([null]),
    number_too_big: reply(200, `{"success":true,"data":[{"memberAcctId":"${GIANG}","shopId":101,"coinBal2":1e999}]}`, "OK"),
  };
  for (const [name, response] of Object.entries(answers)) list(name, hk(LIST, response));
  const rows = {
    two_same: [memberRow(), memberRow()], other_uid: [listRow(BINH)], other_shop: [memberRow({ shopId: OTHER_SHOP })],
    disabled: [memberRow({ isEnabled: false })], enabled_number: [memberRow({ isEnabled: 1 })], cards_null: [memberRow({ memberCardList: null })],
    no_card: [memberRow({ memberCardList: [] })], two_cards: [memberRow({ memberCardList: [snapshotCard(PCARD), snapshotCard(A1)] })],
    other_code: [memberRow({ memberCardList: [snapshotCard({ ...PCARD, code: "PCARD-9" })] })],
    other_chip: [memberRow({ memberCardList: [snapshotCard({ ...PCARD, chip: "FFFFFFFF" })] })], card_null: [memberRow({ memberCardList: [null] })],
    chip_missing: [memberRow({ memberCardList: [{ memberCode: PCARD.code }] })],
  };
  for (const [name, data] of Object.entries(rows)) list(name, memberList(data));
  // Danh sách tìm theo số điện thoại có cả người khác; mã cửa hàng dạng chữ, chip chữ thường vẫn nhận.
  list("among_others", memberList([
    listRow(BINH), { ...memberRow({ shopId: "101", memberCardList: [{ icCard: PCARD.chip.toLowerCase(), memberCode: PCARD.code, a: [{ c: 1, b: 2 }] }], tags: ["b", "a"] }), Z: 1, a: null },
    memberRow({ shopId: OTHER_SHOP }),
  ]));
}

function recoverySaveCases(add) {
  const end = (name, during, options = {}) => add(restore(`save_${name}`, [...START(), ...ATTACH(), attached(), memberList(undefined, { during })], options));
  end("card_lock_changed", { [cardLockPath(PCARD.code)]: { recoveryId: "a".repeat(64) } });
  end("account_lock_deleted", { [accountLockPath(GIANG)]: null });
  end("lease_taken", { [recoveryPath()]: { lease: { token: "luot-khac", expiresAt: NOW + MINUTE_MS } } });
  end("member_deleted", { [memberPath(GIANG)]: null });
  end("mark_changed", { [shardPath(GIANG)]: shard(GIANG, "a".repeat(64)) });
  const saved = (name, options) => add(restore(`member_${name}`, FULL(), options));
  saved("missing", { member: null });
  saved("other_uid", { member: giang({ remoteUid: BINH }) });
  saved("other_shop", { member: giang({ shopId: OTHER_SHOP }) });
  saved("shop_text", { member: giang({ shopId: "101" }) });
  saved("syncing", { member: giang({ syncLease: { token: "cu", expiresAt: iso(NOW + 1) } }) });
  saved("sync_finished", { member: giang({ syncLease: { token: "cu", expiresAt: iso(NOW) } }) });
  saved("sync_lease_null", { member: giang({ syncLease: null }) });
  saved("has_other_card", { member: giang({ memberCode: "CARD-KHAC" }) });
  saved("has_this_card", { member: giang({ memberCode: PCARD.code }) });
  saved("card_blank", { member: giang({ memberCode: "" }) });
  saved("never_imported", { member: without(giang(), "hkSnapshot", "hkImportHash", "hkImportedAt") });
  add(restore("shard_missing", FULL(), { set: { [shardPath(GIANG)]: null } }));
  add(restore("shard_without_hashes", FULL(), { set: { [shardPath(GIANG)]: { shopId: SHOP } } }));
  add(restore("shard_without_member", FULL(), { set: { [shardPath(GIANG)]: { shopId: SHOP, hashes: { "uid-khac": "f".repeat(64) } } } }));
}

function recoveryAgainCases(add) {
  const only = Object.fromEntries(Object.keys(BALANCES).map((key) => [key, key === "coinBal2" ? 35 : undefined]));
  const lost = [off(only), check(), takeInfo(), switchOn(), on(only), check(), takeInfo(), confirm(TIMEOUT)];
  const again = [{}, AGAIN];
  add(restore("lost_attach_arrived", [...lost, attached(only), attached(only), attached(only), memberList()], { runs: again }));
  add(restore("lost_attach_not_arrived", [...lost, on(only)], { runs: again }));
  add(restore("refused_attach_again", [...lost.slice(0, -1), confirm(jwRefused("Máy bận")), on(only)], { runs: again }));
  add(restore("attach_not_seen_then_seen", [
    ...lost.slice(0, -1), confirm(), on(only), attached(only), attached(only), attached(only), memberList(),
  ], { runs: again }));
  // Lệnh gắn đã xong mà HK chưa thấy thẻ: lượt sau dùng lại câu trả lời đã ghi, không gửi lần hai.
  add(restore("attach_done_still_not_seen", [
    ...lost.slice(0, -1), confirm(), on(only), on(only), check(), takeInfo(), on(only), check(), takeInfo(), on(only),
  ], { runs: again }));
  add(restore("attach_done_other_serial", [
    ...lost.slice(0, -1), confirm(), on(only), on(only), check(), takeInfo(), on(only), check("DSN-0002"), takeInfo(),
  ], { runs: again }));
  const buy = [off(only), check(), takeInfo(0), deposit(), switchOn(), on(only), check(), takeInfo(0), ...purchase()];
  add(restore("buy_done_then_attach_again", [
    ...buy, jw(P.details, NETWORK), on(only), check(), takeInfo(0), deposit(), on(only), check(), takeInfo(0), deposit(), saleItems(), methods(),
    on(only), confirm(), attached(only), memberList(),
  ], { runs: again }));
  add(restore("buy_done_item_changed", [
    ...buy, jw(P.details, NETWORK), on(only), check(), takeInfo(0), deposit(), on(only), check(), takeInfo(0), deposit(),
    jw(P.items, jwOk([{ ...saleItem, taxRate: 10 }])),
  ], { runs: again }));
  add(restore("buy_canceled_then_again", [
    ...buy.slice(0, 11), cardSold(jwRefused("Không bán được thẻ")), canceled(), on(only),
  ], { runs: again }));
  add(restore("enable_lost_then_again", [
    off(only), check(), takeInfo(), switchOn(TIMEOUT), on(only), check(), takeInfo(), on(only), check(), takeInfo(), confirm(), attached(only), memberList(),
  ], { runs: again }));
  add(restore("journal_odd_state", [on(only), check(), takeInfo(), on(only), check(), takeInfo()], {
    recovery: { requests: { [requestKey(P.confirm)]: { hash: "x", state: "KHAC" } }, balanceBefore: { coinBal2: 35 } },
  }));
  add(restore("journal_same_request_odd_state", [on(only), check(), takeInfo(), on(only), check(), takeInfo()], {
    recovery: { requests: { [requestKey(P.confirm)]: { hash: CONFIRM_HASH, state: "KHAC" } }, balanceBefore: { coinBal2: 35 } },
  }));
  add(restore("journal_sending_other_request", [on(only)], {
    recovery: { requests: { [requestKey(P.create)]: { hash: "x", state: "SENDING" } }, balanceBefore: { coinBal2: 35 } },
  }));
  add(restore("journal_null", [on(), check(), takeInfo(), ...ATTACH(), attached(), memberList()], { recovery: { requests: null } }));
  add(restore("review_then_all_fields_again", [...START(), on(), check(), takeInfo(), confirm(NETWORK), attached(), attached(), attached(), memberList()], { runs: again }));
}

function recoveryInterleavingCases(add) {
  const taken = { during: { [recoveryPath()]: { lease: { token: "luot-khac", expiresAt: NOW + 6 * MINUTE_MS } } } };
  add(restore("lease_taken_during_first_read", [off({}, taken)]));
  add(restore("lease_taken_during_enable", [off(), check(), takeInfo(), switchOn(undefined, taken), on(), check(), takeInfo()]));
  add(restore("lease_taken_during_attach", [...START(), on(), check(), takeInfo(), confirm(undefined, taken)]));
  add(restore("deleted_during_first_read", [off({}, { during: { [recoveryPath()]: null } })]));
  const nested = (minutes) => ({ nested: { kind: "recovery", id: RID, advance: minutes * MINUTE_MS } });
  add(restore("two_runs_at_once", [...START(), on(), check(), takeInfo(), confirm(undefined, nested(0)), attached(), memberList()]));
  add(restore("second_run_too_early", [...START(), on(), check(), takeInfo(), confirm(undefined, nested(5)), attached(), memberList()]));
  // Lượt đầu treo quá 6 phút: lượt sau thấy lệnh gắn chưa rõ kết quả thì dừng, không gửi lại; lượt đầu không ghi được.
  add(restore("second_run_takes_over", [...START(), on(), check(), takeInfo(), confirm(undefined, nested(7)), on()]));
  add(restore("slow_calls_pass_the_lease", [
    off({}, { advance: 7 * MINUTE_MS }), check(), takeInfo(), switchOn(), ...ATTACH(), attached(), memberList(),
  ]));
}

// ---------- Xóa dấu nhập, gọi thẳng ----------

function cacheCases(add) {
  const row = listRow(AN, [A1]);
  const mark = importHash(row);
  const profile = member(AN, [A1]);
  const changed = { ...profile, hkSnapshot: listRow(AN, []) };
  const cache = (name, before, after, stored = shard(AN, mark), uid = AN, shopId = SHOP) => add({
    name: `cache_${name}`, base: "main", set: stored === null ? {} : { [shardPath(uid, shopId)]: stored }, shopId: SHOP, jwCache: "cold",
    runs: [{ kind: "cache", id: uid, advance: 0, before, after }], steps: [],
  });
  cache("snapshot_changed", profile, changed);
  cache("snapshot_same", profile, { ...profile, fullName: "Tên Mới" });
  cache("cards_reordered", member(AN, [A1, A2]), { ...member(AN, [A1, A2]), hkSnapshot: listRow(AN, [A2, A1]) }, shard(AN, importHash(listRow(AN, [A1, A2]))));
  cache("snapshot_lost", profile, without(profile, "hkSnapshot"));
  cache("snapshot_null", profile, { ...profile, hkSnapshot: null });
  cache("hash_lost", profile, without(profile, "hkImportHash"));
  cache("both_lost", profile, without(profile, "hkSnapshot", "hkImportHash"));
  cache("member_deleted", profile, null);
  cache("member_created", null, changed);
  cache("never_imported", without(profile, "hkImportHash"), without(changed, "hkImportHash"));
  cache("hash_added_without_match", without(profile, "hkImportHash"), changed);
  cache("newer_import_kept", profile, changed, shard(AN, "a".repeat(64)));
  cache("shard_missing", profile, changed, null);
  cache("shard_without_hashes", profile, changed, { shopId: SHOP });
  cache("shard_hashes_null", profile, changed, { shopId: SHOP, hashes: null });
  cache("mark_blank", { ...profile, hkImportHash: "" }, { ...changed, hkImportHash: "x" }, shard(AN, ""));
  cache("shop_text", { ...profile, shopId: "101" }, changed);
  cache("shop_from_after", without(profile, "shopId"), changed);
  cache("shop_missing", without(profile, "shopId"), without(changed, "shopId"));
  cache("shop_fraction", { ...profile, shopId: 101.5 }, changed);
  cache("shop_null", { ...profile, shopId: null }, { ...changed, shopId: null }, shard(AN, mark), AN, 0);
  cache("uid_starting_with_digit", profile, changed, shard("9-so-dau", mark), "9-so-dau");
  cache("uid_with_dash_and_underscore", profile, changed, shard("a_b-C", mark), "a_b-C");
}

// ---------- Bảng luật thuần ----------

function pure(work) {
  try {
    return { result: work() ?? null };
  } catch (error) {
    return { error: { type: error?.constructor?.name ?? typeof error, message: error.message } };
  }
}

function ruleCases() {
  const cases = [];
  const group = (rule, inputs, work) => {
    for (const input of inputs) cases.push({ rule, input, ...pure(() => work(input)) });
  };
  const row = listRow(AN, [A1, A2]);
  group("importHash", [
    row, { ...row, memberCardList: [A2, A1].map(snapshotCard) }, Object.fromEntries(Object.entries(row).reverse()), without(row, "phone"),
    { ...row, phone: null }, { ...row, coinBal2: 35.5 }, { ...row, coinBal2: 1e21 }, { ...row, coinBal2: 1e-7 }, { ...row, coinBal2: -0 },
    { ...row, tags: ["b", "a"] }, { ...row, tags: ["a", "b"] }, { ...row, tags: [{ b: 1, a: [{ d: 1, c: 2 }] }] }, { ...row, realName: "Đặng \"A\" \\ \u2028 \ud83d\ude00 \u0007" },
    { ...row, "é": 1, z: 2, "\ud83d\ude00": 3, "\uffee": 4, Z: 5, 10: 6, 9: 7, a: 8 }, { ...row, memberCardList: null }, { ...row, memberCardList: "x" }, { ...row, memberCardList: [] },
    { ...row, memberCardList: [3, 1, 2, 10, "a", null, true, { b: 1 }, { a: 1 }, [1]] },
    { ...row, memberCardList: [{ memberCode: "B", icCard: "1" }, { icCard: "1", memberCode: "A" }, { memberCode: "A", icCard: "1" }] },
    { ...row, memberCardList: [{ remark: "\uffee" }, { remark: "\ud83d\ude00" }] },
    { ...row, nested: { memberCardList: [2, 1] } }, {},
  ], importHash);
  group("importShard", [AN, BINH, CHI, GIANG, "", "9-so-dau", "Ä", "\ud83d\ude00", "mock-member-account"], importShard);
  group("importRow", [
    row, { ...row, shopId: "101" }, { ...row, shopId: " 101 " }, { ...row, shopId: 102 }, { ...row, shopId: null }, without(row, "shopId"), { ...row, shopId: [101] },
    { ...row, memberAcctId: "" }, { ...row, memberAcctId: 5 }, { ...row, memberAcctId: "a".repeat(128) }, { ...row, memberAcctId: "a".repeat(129) },
    { ...row, memberAcctId: "uid an" }, { ...row, memberAcctId: "uid-an\n" }, without(row, "memberAcctId"), null, "x", 5, [], [row], {}, false,
  ], (value) => normalizeImportRow(value, SHOP));
  return cases;
}

/** Giờ chờ của lượt gỡ thẻ kế tiếp: chạy chính trigger `onMemberCardReturnJob` với hàng đợi giả. */
async function queueCases() {
  const queued = [];
  const functionsAdmin = require("firebase-admin/functions");
  const queueOf = Object.getPrototypeOf(functionsAdmin.getFunctions());
  const { taskQueue } = queueOf;
  queueOf.taskQueue = (name) => ({ enqueue: async (data, options) => queued.push({ name, data, options }) });
  const cases = [];
  try {
    const { onMemberCardReturnJob } = require("../lib/member/cardReturnWorker");
    const times = [
      undefined, null, "", iso(NOW), iso(NOW + 2 * SECOND_MS), iso(NOW + 2001), iso(NOW + 30 * SECOND_MS), iso(NOW + 29_001),
      iso(NOW + 300 * SECOND_MS), iso(NOW + 301 * SECOND_MS), iso(NOW - 5 * SECOND_MS), iso(NOW + 1), "không phải giờ", 5,
    ];
    const events = [
      ...times.map((nextAttemptAt) => ({ before: "RUNNING", after: "QUEUED", nextAttemptAt })),
      { before: null, after: "QUEUED" }, { before: "QUEUED", after: "QUEUED" }, { before: "RUNNING", after: "NEEDS_REVIEW" }, { before: "QUEUED", after: null },
    ];
    for (const { before, after, nextAttemptAt } of events) {
      queued.length = 0;
      const data = (status) => (status === null ? undefined : { status, ...(status === after && nextAttemptAt !== undefined ? { nextAttemptAt } : {}) });
      await onMemberCardReturnJob.run({
        data: { before: { data: () => data(before) }, after: { data: () => data(after) } }, params: { jobId: JOB },
      });
      cases.push({ before, after, nextAttemptAt: nextAttemptAt === undefined ? { $undefined: true } : nextAttemptAt, queued: clone(queued) });
    }
  } finally {
    queueOf.taskQueue = taskQueue;
  }
  return cases;
}

// ---------- Chạy ----------

function jposCommit() {
  return execSync("git log -1 --format=%h -- src", { cwd: `${__dirname}/..` }).toString().trim();
}

async function warm(mode) {
  catalog.resetJoyworldAccessTokenCachesForTest();
  if (mode === "cold") return;
  record.warming = true;
  try {
    await catalog.getJoyworldManagerAccessToken();
    await catalog.getJoyworldCashierAccessToken(SHOP);
  } finally {
    record.warming = false;
  }
}

async function runScenario(scenario) {
  await seed({ ...BASES[scenario.base], ...scenario.set });
  const before = await dump(true);
  if (scenario.shopId === null) delete process.env.HK_API_SHOP_ID;
  else process.env.HK_API_SHOP_ID = String(scenario.shopId);
  timers.setTime(NOW);
  await warm(scenario.jwCache);
  Object.assign(record, { seed: scenario.name, steps: [...scenario.steps], calls: [], random: {}, problems: [], last: await dump() });
  record.active = true;
  const results = [];
  try {
    for (const run of scenario.runs) {
      if (run.advance) advance(run.advance);
      if (run.during) {
        await applyDuring(run.during);
        record.last = await dump();
      }
      const outcome = await runOnce(run);
      const seen = await observe();
      results.push({ at: iso(Date.now()), ...outcome, seen });
    }
  } finally {
    record.active = false;
    timers.setTime(NOW);
  }
  if (record.steps.length > 0) record.problems.push(`còn ${record.steps.length} phản hồi chưa dùng: ${record.steps[0].target}`);
  const problems = record.problems.map((problem) => `${scenario.name}: ${problem} -> ${JSON.stringify(results.map((item) => item.error ?? "ok"))}`);
  return {
    entry: {
      name: scenario.name, base: scenario.base, set: clone(scenario.set), now: iso(NOW), shop_id: scenario.shopId, jw_cache: scenario.jwCache,
      runs: clone(scenario.runs), results, writes: changes(before, await dump(true)), calls: record.calls, random: record.random,
    },
    problems,
  };
}

/** Chạy các phần trong tiến trình con, ghép kết quả. */
async function runParts() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "jjl-card-jobs-"));
  try {
    const parts = await Promise.all(Array.from({ length: PARTS }, (_, index) => new Promise((resolve, reject) => {
      const file = path.join(folder, `${index + 1}.json`);
      const env = {
        ...without(process.env, "NODE_TEST_CONTEXT", "HK_API_BASE_URL", "HK_API_APP_ID", "HK_API_KEY", "JOYWORLD_BASE_URL", "JOYWORLD_USER", "JOYWORLD_PASS"),
        GCLOUD_PROJECT: `${PROJECT}-${index + 1}`, POS_CARD_JOB_SCENARIOS_PART: `${index + 1}/${PARTS}`, POS_CARD_JOB_SCENARIOS_PART_OUT: file,
      };
      execFile(process.execPath, [__filename], { env, maxBuffer: 1 << 28 }, (error, stdout) => {
        if (error) reject(new Error(`phần ${index + 1} lỗi:\n${stdout.slice(-4000)}`));
        else resolve(JSON.parse(fs.readFileSync(file, "utf8")));
      });
    })));
    return { scenarios: parts.flatMap((part) => part.scenarios), problems: parts.flatMap((part) => part.problems) };
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

const summary = (entry) => ({
  name: entry.name,
  results: entry.results.map((item) => (item.error ? `${item.error.type}:${item.error.message}` : "ok")),
  calls: entry.calls.map((item) => `${item.to}:${item.reply.target.split("/").slice(-2).join("/")}:${item.reply.kind}`),
  jobs: Object.entries(entry.writes).filter(([key]) => /^pos_member_card_return_jobs\/[^/]+$/.test(key)).map(([, value]) => value && [
    value.status, value.nextAttemptAt, ...value.items.map((item) => `${item.state}|${item.attempts}|${item.mutationSent}|${item.knownRejected}|${item.lastError}`),
  ]),
  recoveries: Object.entries(entry.writes).filter(([key]) => /^pos_partner_card_recoveries\/[^/]+$/.test(key)).map(([, value]) => value && [
    value.state, value.error, ...Object.values(value.requests ?? {}).map((item) => item.state),
  ]),
  written: Object.keys(entry.writes),
});

test("sinh bộ tình huống việc nền của thẻ qua backend JJL", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  timers = t.mock.timers;
  const cases = [];
  for (const group of [
    returnSuccessCases, returnProfileCases, returnMissingMemberCases, returnStateCases, returnClaimCases, returnAccessCases, returnLockCases,
    returnReadCases, returnSendCases, returnVerifyCases, returnAttemptCases, returnTimeCases, returnInterleavingCases,
    recoverySuccessCases, recoveryClaimCases, recoveryAccessCases, recoveryOwnerCases, recoveryAvailabilityCases, recoveryEnableCases,
    recoveryAttachCases, recoveryBalanceCases, recoverySnapshotCases, recoverySaveCases, recoveryAgainCases, recoveryInterleavingCases, cacheCases,
  ]) group((scenario) => cases.push(scenario));
  assert.equal(new Set(cases.map((item) => item.name)).size, cases.length, "trùng tên tình huống");
  const only = process.env.POS_CARD_JOB_SCENARIOS_ONLY ? new RegExp(process.env.POS_CARD_JOB_SCENARIOS_ONLY) : null;
  const runSome = async (wanted) => {
    const ran = { scenarios: [], problems: [] };
    for (const [index, scenario] of cases.entries()) {
      if (!wanted(scenario, index)) continue;
      const { entry: result, problems: seen } = await runScenario(scenario);
      ran.scenarios.push({ index, result });
      ran.problems.push(...seen);
    }
    catalog.resetJoyworldAccessTokenCachesForTest();
    return ran;
  };
  if (PART) {
    const [number, count] = [Number(PART[1]), Number(PART[2])];
    const ran = await runSome((scenario, index) => index % count === number - 1);
    fs.writeFileSync(process.env.POS_CARD_JOB_SCENARIOS_PART_OUT, JSON.stringify(ran), "utf8");
    return;
  }
  const ran = only ? await runSome((scenario) => only.test(scenario.name)) : await runParts();
  const problems = ran.problems;
  const scenarios = ran.scenarios.sort((left, right) => left.index - right.index).map((item) => item.result);
  if (process.env.POS_CARD_JOB_SCENARIOS_DEBUG) {
    fs.writeFileSync(process.env.POS_CARD_JOB_SCENARIOS_DEBUG, `${scenarios.map((item) => JSON.stringify(summary(item))).join("\n")}\n`, "utf8");
  }
  assert.deepEqual(problems, [], "phản hồi soạn sẵn không khớp các lần JPOS gọi");
  if (only) return;
  assert.equal(scenarios.length, cases.length, "thiếu tình huống");
  const rules = ruleCases();
  const queue = await queueCases();

  // Soát nhanh: tình huống chính phải ra đúng như đọc từ code, để bộ sinh hỏng thì biết ngay.
  const byName = Object.fromEntries(scenarios.map((item) => [item.name, item]));
  const jobOf = (name) => byName[name].writes[jobPath()];
  const wanted = {
    one_card: "COMPLETED|COMPLETED", four_cards: "COMPLETED|COMPLETED,COMPLETED,COMPLETED,COMPLETED", already_free: "COMPLETED|COMPLETED",
    unknown_still_bound: "NEEDS_REVIEW|NEEDS_REVIEW", send_refused: "NEEDS_REVIEW|NEEDS_REVIEW", send_network: "QUEUED|UNKNOWN",
    owner_list_network: "QUEUED|READY", verify_check_network: "QUEUED|UNKNOWN", member_missing_network: "QUEUED|LOCAL_PENDING",
    member_missing_already_free: "QUEUED|LOCAL_PENDING", card_lock_taken_during_failed_read: "QUEUED|READY",
    lost_then_gone: "COMPLETED|COMPLETED", lost_then_still_bound: "NEEDS_REVIEW|NEEDS_REVIEW", over_140_seconds: "QUEUED|COMPLETED,READY,READY",
    exactly_140_seconds: "COMPLETED|COMPLETED,COMPLETED,COMPLETED", paused_during_first_read: "PAUSED|READY",
    paused_during_send: "PAUSED|COMPLETED,READY", attempts_5_fails: "NEEDS_REVIEW|NEEDS_REVIEW", access_no_permission: "NEEDS_REVIEW|NEEDS_REVIEW,NEEDS_REVIEW,NEEDS_REVIEW,COMPLETED,NEEDS_REVIEW,NEEDS_REVIEW",
    second_run_takes_over_gone: "COMPLETED|COMPLETED", three_fail_fourth_waits: "QUEUED|READY,READY,READY,READY",
  };
  const got = Object.fromEntries(Object.keys(wanted).map((name) => [name, `${jobOf(name)?.status}|${jobOf(name)?.items.map((item) => item.state)}`]));
  assert.deepEqual(got, wanted);
  const unbinds = (name) => byName[name].calls.filter((item) => item.reply.target === P.returnCard).length;
  for (const name of ["one_card", "lost_then_gone", "lost_then_still_bound", "second_run_takes_over_gone", "second_run_takes_over_before_send"]) {
    assert.equal(unbinds(name), 1, `${name}: chỉ gửi lệnh gỡ một lần`);
  }
  assert.equal(byName.one_card.calls[2].headers["JJ-BizCode"], op(1));
  assert.equal(byName.one_card.writes[memberPath(AN)].memberCode, A2.code);
  assert.deepEqual(byName.one_card.writes[shardPath(AN)].hashes, { "uid-khac": "f".repeat(64) });
  assert.equal(byName.profile_card_not_in_snapshot.writes[shardPath(AN)], undefined);
  const recoveryOf = (name) => byName[`recovery_${name}`].writes[recoveryPath()];
  const states = {
    enable_and_attach: "COMPLETED|null", buy_a_free_card_attached: "COMPLETED|null", buy_a_free_card_then_attach: "COMPLETED|null",
    attach_refused: "NEEDS_REVIEW|Không gắn được", lost_attach_arrived: "COMPLETED|null", balance_kept_one_field: "COMPLETED|null",
    lost_attach_not_arrived: "NEEDS_REVIEW|Lần gắn trước chưa rõ kết quả. Cần quản lý đối chiếu, không gửi lại tự động.",
    balance_changed: "NEEDS_REVIEW|Số dư đã thay đổi trong lúc khôi phục. Cần quản lý đối chiếu; hệ thống không tự nạp bù hoặc trừ số dư.",
    buy_card_refused_cancel_used_before: "NEEDS_REVIEW|Không bán được thẻ", old_error_cleared: "COMPLETED|null",
    journal_same_request_odd_state: "NEEDS_REVIEW|Yêu cầu trước chưa được xác nhận. Không lặp lại thao tác HK.",
  };
  assert.deepEqual(Object.fromEntries(Object.keys(states).map((name) => [name, `${recoveryOf(name)?.state}|${recoveryOf(name)?.error}`])), states);
  assert.equal(recoveryOf("enable_and_attach").requests[requestKey(P.confirm)].hash, CONFIRM_HASH);
  const WRITABLE = /^(pos_members|pos_member_card_locks|pos_member_card_return_jobs|pos_partner_card_recoveries|pos_member_import_state)\/[^/]+$|^pos_member_card_return_jobs\/[^/]+\/attempts\/[^/]+$/;
  for (const item of scenarios) assert.ok(Object.keys(item.writes).every((key) => WRITABLE.test(key)), item.name);

  if (process.env.POS_CARD_JOB_SCENARIOS_OUT) {
    // Mỗi tình huống một dòng cho gọn.
    const head = JSON.stringify({
      source: { jpos_commit: jposCommit(), generator: "functions/test/posCardJobScenarios.emulator.js", generated_at: iso(NOW), tz: process.env.TZ },
      hk: { base_url: HK.baseUrl, app_id: HK.appId, key: HK.key },
      joyworld: { base_url: JW.baseUrl, user: JW.user, password: JW.pass, warm: WARM },
      now: iso(NOW), bases: BASES, rules, queue,
    }, null, 1);
    const rows = scenarios.map((item) => JSON.stringify(item)).join(",\n");
    fs.writeFileSync(process.env.POS_CARD_JOB_SCENARIOS_OUT, `${head.slice(0, -2)},\n "scenarios": [\n${rows}\n]}\n`, "utf8");
  }
});
