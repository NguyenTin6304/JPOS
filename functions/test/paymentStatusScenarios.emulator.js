/* eslint-disable @typescript-eslint/no-require-imports */
// JJL bước C, đợt 3, phần A: sinh bộ tình huống cho luật dựng trạng thái thanh toán (`paymentStatusSnapshot`), để
// backend JJL phát lại khi gửi trạng thái cho máy POS qua SSE (jjl-data-sync,
// api/tests/fixtures/pos_payment_status_scenarios.json).
//
// Chạy chính code JPOS đã build (lib/). Hàm này thuần, không đọc ghi Firestore; vẫn bắt đặt biến của emulator để lỡ có
// kết nối thì không chạm project thật. Đầu vào: mọi tài liệu đơn trong bộ tình huống ghi song song
// (api/tests/fixtures/shadow_scenarios.json, sinh từ code JPOS chạy thật), cộng các đơn soạn tay cho những nhánh lạ của
// JavaScript (trường thiếu, `===` khác kiểu, `??`, mảng lần thử sai dạng).
//
//   npm run build && FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 GCLOUD_PROJECT=demo-jjl-payment-status \
//     SHADOW_SCENARIOS_IN=<shadow_scenarios.json> POS_PAYMENT_STATUS_SCENARIOS_OUT=<file> \
//     node test/paymentStatusScenarios.emulator.js
//
// Dữ liệu đều là dữ liệu giả.
const { execSync } = require("node:child_process");
const fs = require("node:fs");

const PROJECT = "demo-jjl-payment-status";
if (process.env.GCLOUD_PROJECT !== PROJECT || process.env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:8085") {
  throw new Error(`Chỉ chạy với FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 và GCLOUD_PROJECT=${PROJECT}.`);
}
const input = process.env.SHADOW_SCENARIOS_IN;
const output = process.env.POS_PAYMENT_STATUS_SCENARIOS_OUT;
if (!input || !output) {
  throw new Error("Thiếu SHADOW_SCENARIOS_IN hoặc POS_PAYMENT_STATUS_SCENARIOS_OUT.");
}

const { paymentStatusSnapshot } = require("../lib/payment/paymentStatusProjection");

const ORDER_ID = "ORD-1796000000000-PSTAT1";
const UPDATED_AT = "2026-12-07T03:00:00.000Z";
const T1 = "2026-12-07T03:01:00.000Z";
const T2 = "2026-12-07T03:02:00.000Z";
const T3 = "2026-12-07T03:03:00.000Z";
const BASE = { localOrderId: ORDER_ID, status: "DRAFT", updatedAt: UPDATED_AT };

function attempt(orderCode, status, extra = {}) {
  return { orderCode, status, amount: 222, ...extra };
}

function payos(currentOrderCode, attempts, extra = {}) {
  return { provider: "payos", currentOrderCode, attempts, ...extra };
}

function order(fields) {
  return { ...BASE, ...fields };
}

const CRAFTED = [
  { name: "chua-co-paymentDetails", order: order({}) },
  { name: "paymentDetails-null", order: order({ paymentDetails: null }) },
  { name: "thieu-attempts", order: order({ paymentDetails: { provider: "payos", currentOrderCode: 1 } }) },
  { name: "attempts-la-doi-tuong", order: order({ paymentDetails: payos(1, { 0: attempt(1, "PENDING") }) }) },
  { name: "attempts-la-chuoi", order: order({ paymentDetails: payos(1, "PENDING") }) },
  { name: "attempts-rong", order: order({ paymentDetails: payos(1, []) }) },
  { name: "attempt-null", order: order({ paymentDetails: payos(1, [null]) }) },
  { name: "attempt-la-so", order: order({ paymentDetails: { provider: "payos", attempts: [5] } }) },
  { name: "attempt-la-chuoi", order: order({ paymentDetails: { provider: "payos", attempts: ["PAID"] } }) },
  {
    name: "ma-hien-tai-khop",
    order: order({ paymentDetails: payos(2, [attempt(1, "CANCELLED"), attempt(2, "PENDING")]) }),
  },
  {
    name: "ma-hien-tai-khong-khop",
    order: order({ paymentDetails: payos(3, [attempt(1, "CANCELLED"), attempt(2, "PENDING")]) }),
  },
  {
    name: "ma-hien-tai-la-chuoi",
    order: order({ paymentDetails: payos("2", [attempt(2, "PENDING")]) }),
  },
  {
    name: "ma-hien-tai-null",
    order: order({ paymentDetails: payos(null, [attempt(null, "FAILED"), attempt(2, "PENDING")]) }),
  },
  {
    // Cả hai thiếu: undefined === undefined, lần thử không có mã vẫn khớp.
    name: "thieu-ma-hien-tai-va-ma-lan-thu",
    order: order({ paymentDetails: { provider: "payos", attempts: [{ status: "CREATING", amount: 222 }] } }),
  },
  {
    name: "da-tra-theo-ma-doi-soat",
    order: order({
      status: "LOCAL_PAID",
      paidAt: T3,
      payosReconciliation: { orderCode: 2, verifiedAt: T2 },
      paymentDetails: payos(1, [
        attempt(1, "CANCELLED"),
        attempt(2, "PAID", { paidAt: T1, confirmationSource: "API_CHECK" }),
      ]),
    }),
  },
  {
    name: "da-tra-theo-paidAt",
    order: order({
      status: "LOCAL_PAID",
      paidAt: T2,
      paymentDetails: payos(1, [
        attempt(1, "PAID", { paidAt: T1, confirmationSource: "WEBHOOK" }),
        attempt(2, "PAID", { paidAt: T2, confirmationSource: "API_CHECK" }),
      ]),
    }),
  },
  {
    name: "da-tra-ca-hai-thieu-paidAt",
    order: order({
      status: "LOCAL_PAID",
      paymentDetails: payos(9, [attempt(1, "PAID", { confirmationSource: "WEBHOOK" })]),
    }),
  },
  {
    name: "da-tra-lay-lan-thu-hien-tai",
    order: order({
      status: "SYNCING",
      paidAt: T3,
      payosReconciliation: { orderCode: 7 },
      paymentDetails: payos(5, [attempt(5, "PAID", { paidAt: T1, confirmationSource: "WEBHOOK" })]),
    }),
  },
  {
    // payosReconciliation không có orderCode: lần thử đã trả không có mã vẫn khớp undefined.
    name: "doi-soat-thieu-orderCode",
    order: order({
      status: "LOCAL_PAID",
      payosReconciliation: { dueAt: T2 },
      paymentDetails: payos(3, [{ status: "PAID", paidAt: T1, confirmationSource: "WEBHOOK" }, attempt(3, "PENDING")]),
    }),
  },
  {
    name: "verifiedAt-null",
    order: order({
      status: "LOCAL_PAID",
      paidAt: T1,
      payosReconciliation: { orderCode: 1, verifiedAt: null },
      paymentDetails: payos(1, [attempt(1, "PAID", { paidAt: T1, confirmationSource: "WEBHOOK" })]),
    }),
  },
  {
    name: "xac-nhan-tay",
    order: order({
      status: "LOCAL_PAID",
      paidAt: T2,
      paymentVerificationStatus: "UNVERIFIED",
      paymentDetails: payos(1, [attempt(1, "PENDING")]),
    }),
  },
  {
    name: "chua-doi-chieu-van-nhap",
    order: order({
      paymentVerificationStatus: "UNVERIFIED",
      paymentDetails: payos(1, [attempt(1, "PAID", { paidAt: T1, confirmationSource: "API_CHECK" })]),
    }),
  },
  {
    name: "chua-doi-chieu-da-huy",
    order: order({ status: "CANCELLED", paymentVerificationStatus: "UNVERIFIED" }),
  },
  { name: "da-doi-chieu", order: order({ status: "LOCAL_PAID", paymentVerificationStatus: "VERIFIED" }) },
  { name: "trang-thai-doi-chieu-null", order: order({ paymentVerificationStatus: null }) },
  { name: "goi-thanh-vien", order: order({ orderKind: "MEMBER_PACKAGE" }) },
  { name: "orderKind-null", order: order({ orderKind: null }) },
  { name: "orderKind-rong", order: order({ orderKind: "" }) },
  { name: "trang-thai-chu-thuong", order: order({ paymentDetails: payos(1, [attempt(1, "paid", { paidAt: T1 })]) }) },
  { name: "ma-payos-lon", order: order({ paymentDetails: payos(179418960000520, [attempt(179418960000520, "PENDING")]) }) },
  { name: "don-rong", order: {} },
  { name: "thieu-updatedAt", order: { localOrderId: ORDER_ID, status: "DRAFT" } },
];

function shadowOrders(file) {
  const fixture = JSON.parse(fs.readFileSync(file, "utf8"));
  const seen = new Set();
  const orders = [];
  for (const scenario of fixture.scenarios) {
    const documents = [scenario.initial, ...scenario.steps.map((step) => step.documentAfter)];
    documents.forEach((document, index) => {
      if (!document) return;
      const key = JSON.stringify(document);
      if (seen.has(key)) return;
      seen.add(key);
      orders.push({ name: `${scenario.name}#${index}`, order: document });
    });
  }
  return orders;
}

function run({ name, order: document }) {
  try {
    const snapshot = paymentStatusSnapshot(document);
    // JSON bỏ trường undefined; ghi riêng tên các trường đó để backend kiểm đúng chỗ thiếu.
    const undefinedKeys = Object.keys(snapshot).filter((key) => snapshot[key] === undefined);
    return { name, order: document, snapshot: JSON.parse(JSON.stringify(snapshot)), undefinedKeys };
  } catch (error) {
    return { name, order: document, error: { name: error.constructor.name, message: error.message } };
  }
}

function jposCommit() {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

const cases = [...CRAFTED, ...shadowOrders(input)].map(run);
fs.writeFileSync(
  output,
  `${JSON.stringify({
    source: `JPOS ${jposCommit()}, functions/src/payment/paymentStatusProjection.ts (paymentStatusSnapshot)`,
    cases,
  }, null, 1)}\n`,
);
console.log(`Đã ghi ${cases.length} tình huống (${cases.filter((item) => item.error).length} lỗi) vào ${output}`);
