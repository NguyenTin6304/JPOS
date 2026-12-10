/* eslint-disable @typescript-eslint/no-require-imports */
// JJL bước C, đợt 3, phần B (P7): sinh bộ tình huống cho client PayOS của backend JJL
// (jjl-data-sync, api/app/modules/pos/payos.py; api/tests/fixtures/pos_payos_client_scenarios.json).
//
// Chạy chính thư viện `@payos/node` mà JPOS dùng (functions/node_modules, bản 2.0.5), với `fetch` giả thay cho mạng:
// mỗi tình huống là một lượt gọi `paymentRequests.create`, `get`, `cancel` như payosFunctions.ts, và các phản hồi lần
// lượt của PayOS (kết quả, lỗi HTTP, mất kết nối, hết giờ, đứt giữa thân). Đồng hồ (`Date.now`), `Math.random` và hàm chờ
// của thư viện được cố định, nên thời gian chờ giữa các lần thử ra đúng một số. Ghi lại: từng yêu cầu thư viện gửi
// (URL, header, thân), thời gian chờ đặt cho mỗi lần (`AbortSignal.timeout`), thời gian chờ giữa các lần thử, kết quả
// hoặc lỗi (loại, câu lỗi, cách `isPayOSUnavailableError` của JPOS xếp loại). Kèm vài bảng phép JavaScript mà client
// phải chép (`JSON.stringify`, `parseFloat`, `Date.parse`).
//
// Không gọi mạng, không cần emulator. Khóa đều giả.
//
//   npm run build && TZ=UTC POS_PAYOS_CLIENT_SCENARIOS_OUT=<file> node test/payosClientScenarios.js
const fs = require("node:fs");
const { PayOS, PayOSError, APIError, NotFoundError } = require("@payos/node");
const { createCryptoProvider } = require("@payos/node/lib/crypto");
const { VERSION } = require("@payos/node/lib/version");
const { isPayOSUnavailableError } = require("../lib/payment/payosErrors");

const output = process.env.POS_PAYOS_CLIENT_SCENARIOS_OUT;
if (!output) {
  throw new Error("Thiếu POS_PAYOS_CLIENT_SCENARIOS_OUT.");
}

const CREDENTIALS = {
  clientId: "jjl-client-id-gia",
  apiKey: "jjl-api-key-gia",
  checksumKey: "jjl-checksum-key-gia",
};
const NOW = Date.UTC(2026, 11, 10, 4, 0, 0);
// Như payosService.ts (getPayOS) và payosFunctions.ts (hỏi trạng thái, đối soát, hủy mã).
const JPOS_CLIENT = { timeout: 30_000, maxRetries: 2 };
const STATUS_OPTIONS = { timeout: 4000, maxRetries: 0 };
const RECONCILE_OPTIONS = { timeout: 3000, maxRetries: 0 };
const CANCEL_OPTIONS = { timeout: 5_000, maxRetries: 0 };
const OMIT = Symbol("omit");
const crypto = createCryptoProvider();

const ORDER_ID = "ORD-1796000000000-PAYOS1";
const CREATE_DATA = {
  orderCode: 796000001,
  amount: 222000,
  description: "JJL 796000001",
  returnUrl: `https://jpos.joyworldcityfuns.vn/?orderId=${ORDER_ID}&payment=payos&status=PAID`,
  cancelUrl: `https://jpos.joyworldcityfuns.vn/?orderId=${ORDER_ID}&payment=payos&status=CANCELLED`,
  expiredAt: 1796876100,
  items: [
    { name: "Vé người lớn", quantity: 2, price: 100000 },
    { name: "Nước suối \"Lavie\" 500ml", quantity: 1, price: 22000 },
  ],
};
const CREATED = {
  bin: "970422",
  accountNumber: "0000000000",
  accountName: "PAYOS GIA LAP",
  amount: 222000,
  description: "JJL 796000001",
  orderCode: 796000001,
  currency: "VND",
  paymentLinkId: "fake-link-796000001",
  status: "PENDING",
  expiredAt: 1796876100,
  checkoutUrl: "https://pay.payos.vn/web/fake-link-796000001",
  qrCode: "00020101021238570010A00000072701270006970422011300000000000000208QRIBFTTA53037045406222000",
};
const PENDING = {
  id: "fake-link-796000001",
  orderCode: 796000001,
  amount: 222000,
  amountPaid: 0,
  amountRemaining: 222000,
  status: "PENDING",
  createdAt: "2026-12-10T10:55:00+07:00",
  transactions: [],
  canceledAt: null,
  cancellationReason: null,
};
const PAID = {
  ...PENDING,
  amountPaid: 222000,
  amountRemaining: 0,
  status: "PAID",
  transactions: [{
    reference: "FT26344000001",
    amount: 222000,
    accountNumber: "0000000000",
    description: "JJL 796000001",
    transactionDateTime: "2026-12-10T10:56:00+07:00",
    virtualAccountName: null,
    virtualAccountNumber: null,
    counterAccountBankId: "970422",
    counterAccountBankName: null,
    counterAccountName: "NGUOI MUA GIA",
    counterAccountNumber: "0000000001",
  }],
};
const CANCELLED = {
  ...PENDING,
  status: "CANCELLED",
  canceledAt: "2026-12-10T10:57:00+07:00",
  cancellationReason: "Khách đổi phương thức",
};

function signatureOf(data) {
  return crypto.createSignatureFromObj(data, CREDENTIALS.checksumKey);
}

// Thân kết quả thành công, viết từ chuỗi JSON của `data` (để có số `1.0`, khóa trùng, `__proto__`…). Chữ ký mặc định là
// chữ ký đúng tính bằng chính thư viện; `signature: OMIT` thì không có trường chữ ký.
async function okText(dataText, { signature, code = "\"00\"", desc = "\"success\"" } = {}) {
  const sig = signature === undefined ? await signatureOf(JSON.parse(dataText)) : signature;
  const tail = sig === OMIT ? "" : `,"signature":${JSON.stringify(sig)}`;
  return `{"code":${code},"desc":${desc},"data":${dataText}${tail}}`;
}

async function ok(data, options) {
  return okText(JSON.stringify(data), options);
}

function response(status, body, headers = { "content-type": "application/json" }) {
  return { kind: "response", status, headers, body };
}

function json(status, value, headers) {
  return response(status, JSON.stringify(value), headers);
}

const NETWORK = { kind: "network" };
const TIMEOUT = { kind: "timeout" };

function times(count, step) {
  return Array.from({ length: count }, () => step);
}

const createCall = (data = CREATE_DATA, options) => ({ method: "create", data, ...(options && { options }) });
const getCall = (id = 796000001, options = STATUS_OPTIONS) => ({ method: "get", id, ...(options && { options }) });
const cancelCall = (id = "fake-link-796000001", reason = "Khách đổi phương thức", options = CANCEL_OPTIONS) => ({
  method: "cancel", id, reason, ...(options && { options }),
});

// Chuỗi JSON của `data` để thử phần ký: tính bằng `sortObjDataByKey` và `convertObjToQueryStr` của thư viện.
const SIGNED_DATA = [
  ["ky-khoa-lon-xon-va-khoa-so", String.raw`{"b":1,"a":2,"10":"x","9":"y","4294967295":"z","4294967294":"t","01":"w"}`],
  [
    "ky-gia-tri-dac-biet",
    String.raw`{"s1":"null","s2":"undefined","n":null,"t":true,"f":false,"o":{"z":1,"a":2},"e":[],"num1":1.0,"num2":0.1,` +
      String.raw`"num3":1e21,"num4":1e-7,"num5":-0,"num6":123456789012345678,"num7":2.5,"num8":100,"num9":1E+2,` +
      String.raw`"num10":-1.5e-10,"num11":12345678901234567890,"empty":""}`,
  ],
  [
    "ky-mang-phan-tu-la",
    String.raw`{"arr":[{"b":1,"a":{"y":1,"x":2,"3":0}},3,"ab",true,[1,2],{"__proto__":{"q":1},"c":1},{"n":{"__proto__":1}}],` +
      String.raw`"arr2":[{"x":"null"},{"y":1.50,"z":[{"d":1,"c":2}]}]}`,
  ],
  [
    "ky-chuoi-unicode",
    String.raw`{"vn":"Nguyễn Văn A","emoji":"😀","lone":"\ud800x","pair":"😀","ctrl":"a\u0001b\n\"\\",` +
      String.raw`"arr":[{"s":"\ud83d","t":"x y","u":"\u007f","v":"\u001f\b\f\r\t","w":"😀\udc00"}]}`,
  ],
  ["ky-khoa-unicode", String.raw`{"é":1,"😀":2,"￿":3,"z":4,"Z":5,"":6,"a b":7,"a&b":8,"a=b":9}`],
  ["ky-khoa-trung", String.raw`{"a":1,"b":2,"a":3,"c":[{"k":1,"k":2}]}`],
  ["ky-khoa-proto-doi-tuong", String.raw`{"__proto__":{"x":1},"a":1}`],
  ["ky-khoa-proto-chuoi", String.raw`{"__proto__":"s","b":2}`],
  ["ky-data-la-chuoi", String.raw`"a😀b"`],
  ["ky-data-la-so", "5"],
  ["ky-data-la-mang", String.raw`[{"b":1,"a":2},3,null]`],
  ["ky-data-la-true", "true"],
  ["ky-data-rong", "{}"],
  ["ky-so-lon", String.raw`{"big":12345678901234567890,"tiny":5e-324,"max":1.7976931348623157e308,"inf":1e400}`],
];

async function scenarios() {
  const createdBody = await ok(CREATED);
  const createdSignature = await signatureOf(CREATED);
  const list = [
    // ---------- Tạo mã: create, thư viện như getPayOS (30 giây, thử lại 2 lần) ----------
    { name: "tao-ma-thanh-cong", call: createCall(), steps: [response(200, createdBody)] },
    {
      name: "tao-ma-mo-ta-dac-biet",
      call: createCall({
        orderCode: 12,
        amount: 1.5,
        description: "Bé & mẹ = vui 😀 \"x\" \\  ",
        returnUrl: "https://jpos.joyworldcityfuns.vn/?a=1&b=2",
        cancelUrl: "https://jpos.joyworldcityfuns.vn/?c=é",
        expiredAt: 1796876100,
        items: [{ name: "Gói \u0001 đặc biệt", quantity: 1, price: 1.5 }],
      }),
      steps: [response(200, createdBody)],
    },
    {
      name: "tao-ma-thieu-truong",
      call: createCall({ orderCode: 796000002, amount: 1000, returnUrl: "https://jpos.joyworldcityfuns.vn/" }),
      steps: [json(200, { code: "20", desc: "Thông tin truyền lên không đúng", data: null })],
    },
    { name: "tao-ma-khong-co-chu-ky", call: createCall(), steps: [response(200, await ok(CREATED, { signature: OMIT }))] },
    { name: "tao-ma-sai-chu-ky", call: createCall(), steps: [response(200, await ok(CREATED, { signature: "deadbeef" }))] },
    {
      name: "tao-ma-chu-ky-viet-hoa",
      call: createCall(),
      steps: [response(200, await ok(CREATED, { signature: createdSignature.toUpperCase() }))],
    },
    { name: "tao-ma-chu-ky-la-so", call: createCall(), steps: [response(200, await ok(CREATED, { signature: 123 }))] },
    { name: "tao-ma-chu-ky-rong", call: createCall(), steps: [response(200, await ok(CREATED, { signature: "" }))] },
    {
      name: "tao-ma-trung-don",
      call: createCall(),
      steps: [json(200, { code: "231", desc: "Đơn thanh toán đã tồn tại", data: null })],
    },
    { name: "tao-ma-code-00-khong-data", call: createCall(), steps: [json(200, { code: "00", desc: "success", data: null })] },
    {
      name: "tao-ma-code-so-0",
      call: createCall(),
      steps: [response(200, await ok(CREATED, { code: "0", desc: "\"x\"" }))],
    },
    {
      name: "tao-ma-400",
      call: createCall(),
      steps: [json(400, { code: "20", desc: "Thông tin truyền lên không đúng", data: null })],
    },
    { name: "tao-ma-401", call: createCall(), steps: [json(401, { code: "401", desc: "Unauthorized" })] },
    { name: "tao-ma-403", call: createCall(), steps: [json(403, { code: "403", desc: "Forbidden" })] },
    {
      name: "tao-ma-429-retry-after-roi-thanh-cong",
      call: createCall(),
      steps: [json(429, { code: "429", desc: "Too many requests" }, { "retry-after": "2" }), response(200, createdBody)],
    },
    {
      name: "tao-ma-429-het-luot",
      call: createCall(),
      steps: times(3, json(429, { code: "429", desc: "Too many requests" }, { "retry-after": "1" })),
    },
    {
      name: "tao-ma-500-html-het-luot",
      call: createCall(),
      steps: times(3, response(500, "<html>Bad gateway</html>", { "content-type": "text/html" })),
    },
    {
      name: "tao-ma-502-roi-thanh-cong",
      call: createCall(),
      steps: [response(502, "Bad Gateway", { "content-type": "text/plain" }), response(200, createdBody)],
    },
    { name: "tao-ma-503-error-message", call: createCall(), steps: times(3, json(503, { error: { message: "maintenance" } })) },
    { name: "tao-ma-503-error-chuoi", call: createCall(), steps: times(3, json(503, { error: "down" })) },
    {
      name: "tao-ma-500-error-null",
      call: createCall(),
      steps: times(3, json(500, { error: null, code: "99", desc: "Lỗi hệ thống" })),
    },
    { name: "tao-ma-500-error-0", call: createCall(), steps: times(3, json(500, { error: 0 })) },
    {
      name: "tao-ma-500-error-message-doi-tuong",
      call: createCall(),
      steps: times(3, json(500, { error: { message: { vi: "lỗi", n: 1.5 } } })),
    },
    { name: "tao-ma-500-chi-code", call: createCall(), steps: times(3, json(500, { code: "99" })) },
    { name: "tao-ma-500-than-null", call: createCall(), steps: times(3, response(500, "null")) },
    {
      name: "tao-ma-408-roi-thanh-cong",
      call: createCall(),
      steps: [response(408, "", { "content-type": "text/plain" }), response(200, createdBody)],
    },
    { name: "tao-ma-mat-ket-noi-het-luot", call: createCall(), steps: times(3, NETWORK) },
    { name: "tao-ma-het-gio-het-luot", call: createCall(), steps: times(3, TIMEOUT) },
    { name: "tao-ma-het-gio-roi-thanh-cong", call: createCall(), steps: [TIMEOUT, NETWORK, response(200, createdBody)] },
    { name: "tao-ma-than-khong-phai-json", call: createCall(), steps: [response(200, "<html>ok</html>")] },
    { name: "tao-ma-than-rong", call: createCall(), steps: [response(200, "")] },
    { name: "tao-ma-than-khoang-trang", call: createCall(), steps: [response(200, " \n")] },
    { name: "tao-ma-than-null", call: createCall(), steps: [response(200, "null")] },
    { name: "tao-ma-than-mang", call: createCall(), steps: [response(200, "[]")] },
    { name: "tao-ma-than-so", call: createCall(), steps: [response(200, "5")] },
    { name: "tao-ma-than-chuoi", call: createCall(), steps: [response(200, "\"00\"")] },
    { name: "tao-ma-het-gio-khi-doc-than", call: createCall(), steps: [{ kind: "body-timeout", status: 200 }] },
    { name: "tao-ma-mat-ket-noi-khi-doc-than", call: createCall(), steps: [{ kind: "body-reset", status: 200 }] },
    { name: "tao-ma-500-mat-ket-noi-khi-doc-than", call: createCall(), steps: times(3, { kind: "body-reset", status: 500 }) },
    { name: "tao-ma-co-BOM", call: createCall(), steps: [response(200, `﻿${createdBody}`)] },
    {
      name: "tao-ma-base-url-co-duong-dan",
      client: { ...JPOS_CLIENT, baseURL: "http://127.0.0.1:5055/goc/" },
      call: createCall(),
      steps: [response(200, createdBody)],
    },
    {
      name: "tao-ma-base-url-mac-dinh-va-khoa-doi-tac",
      client: { ...JPOS_CLIENT, baseURL: null, partnerCode: "jjl-partner-gia" },
      call: createCall(),
      steps: [response(200, createdBody)],
    },

    // ---------- Thời gian chờ giữa các lần thử ----------
    ...[
      ["retry-after-0", { "retry-after": "0" }],
      ["retry-after-phan-so", { "retry-after": "0.25" }],
      ["retry-after-co-chu-phia-sau", { "retry-after": "1.5abc" }],
      ["retry-after-ngay-http", { "retry-after": "Thu, 10 Dec 2026 04:00:05 GMT" }],
      // parseFloat đọc được 2026 trước, nên không tới Date.parse: chờ 2026 giây, quá 60 giây thì giãn như thường.
      ["retry-after-iso", { "retry-after": "2026-12-10T04:00:03Z" }],
      ["retry-after-ngay-khong-thu", { "retry-after": "10 Dec 2026 04:00:05 GMT" }],
      ["retry-after-qua-khu", { "retry-after": "Thu, 10 Dec 2026 03:59:00 GMT" }],
      ["retry-after-chu", { "retry-after": "abc" }],
      ["retry-after-120", { "retry-after": "120" }],
      ["retry-after-59.9", { "retry-after": "59.9" }],
      ["retry-after-am", { "retry-after": "-1" }],
      ["retry-after-infinity", { "retry-after": "Infinity" }],
      ["x-ratelimit-reset", { "retry-after": "2", "x-ratelimit-reset": String(NOW / 1000 + 7) }],
      ["x-ratelimit-reset-qua-khu", { "x-ratelimit-reset": String(NOW / 1000 - 7) }],
      ["x-ratelimit-reset-chu", { "retry-after": "2", "x-ratelimit-reset": "soon" }],
    ].map(([name, headers]) => ({
      name: `cho-${name}`,
      call: createCall(),
      steps: [json(429, { code: "429", desc: "Too many requests" }, headers), response(200, createdBody)],
    })),
    {
      name: "cho-gian-cach-6-lan",
      client: { timeout: 30_000, maxRetries: 6 },
      call: createCall(),
      steps: times(7, NETWORK),
    },
    {
      name: "cho-nhieu-0",
      random: 0,
      call: createCall(),
      steps: [...times(2, response(503, "")), response(200, createdBody)],
    },
    {
      name: "cho-nhieu-gan-1",
      random: 0.9999999999999999,
      call: createCall(),
      steps: [...times(2, response(503, "")), response(200, createdBody)],
    },
    {
      name: "tuy-chon-maxRetries-tung-lan",
      call: getCall(796000001, { maxRetries: 2 }),
      steps: [...times(2, response(503, "")), response(200, await ok(PENDING))],
    },
    { name: "tuy-chon-timeout-khong-nguyen", call: getCall(796000001, { timeout: 4000.5, maxRetries: 0 }), steps: [] },
    { name: "tuy-chon-timeout-am", call: getCall(796000001, { timeout: -1, maxRetries: 0 }), steps: [] },
    {
      name: "tuy-chon-timeout-0",
      call: getCall(796000001, { timeout: 0, maxRetries: 0 }),
      steps: [TIMEOUT],
    },

    // ---------- Hỏi trạng thái: get (4 giây, không thử lại; đối soát 3 giây) ----------
    { name: "hoi-trang-thai-da-tra", call: getCall(), steps: [response(200, await ok(PAID))] },
    { name: "hoi-trang-thai-cho", call: getCall(), steps: [response(200, await ok(PENDING))] },
    { name: "hoi-trang-thai-500-khong-thu-lai", call: getCall(), steps: [response(500, "")] },
    { name: "hoi-trang-thai-429-khong-thu-lai", call: getCall(), steps: [json(429, { code: "429", desc: "Too many" })] },
    { name: "hoi-trang-thai-het-gio", call: getCall(), steps: [TIMEOUT] },
    { name: "hoi-trang-thai-404", call: getCall(), steps: [json(404, { code: "101", desc: "Không tìm thấy" })] },
    { name: "hoi-trang-thai-ma-link", call: getCall("fake-link-796000001"), steps: [response(200, await ok(PAID))] },
    { name: "doi-soat-3-giay", call: getCall(796000001, RECONCILE_OPTIONS), steps: [response(200, await ok(PAID))] },
    { name: "hoi-trang-thai-mac-dinh-thu-vien", client: {}, call: getCall(796000001, null), steps: [TIMEOUT, response(200, await ok(PAID))] },

    // ---------- Hủy mã: cancel (5 giây, không thử lại) ----------
    { name: "huy-ma-co-ly-do", call: cancelCall(), steps: [response(200, await ok(CANCELLED))] },
    { name: "huy-ma-khong-ly-do", call: cancelCall(796000001, ""), steps: [response(200, await ok(CANCELLED))] },
    { name: "huy-ma-ly-do-null", call: cancelCall(796000001, null), steps: [response(200, await ok(CANCELLED))] },
    { name: "huy-ma-404", call: cancelCall(), steps: [json(404, { code: "101", desc: "Không tìm thấy đơn" })] },
    { name: "huy-ma-mat-ket-noi", call: cancelCall(), steps: [NETWORK] },
    { name: "huy-ma-500", call: cancelCall(), steps: [response(500, "{\"code\":\"99\",\"desc\":\"Lỗi\"}")] },
  ];
  for (const [name, dataText] of SIGNED_DATA) {
    let body;
    try {
      body = await okText(dataText);
    } catch {
      // Thư viện không tính được chữ ký (phần tử null trong mảng): lúc kiểm, thư viện ném đúng lỗi này.
      body = await okText(dataText, { signature: "0" });
    }
    list.push({ name, call: getCall(), steps: [response(200, body)] });
    list.push({ name: `${name}-sai-chu-ky`, call: getCall(), steps: [response(200, await okText(dataText, { signature: "0" }))] });
  }
  return list;
}

function describeError(error) {
  const type = error?.constructor?.name === "DOMException" ? `DOMException:${error.name}` : error?.constructor?.name;
  const api = error instanceof APIError;
  return {
    type,
    message: error?.message,
    status: api ? error.status ?? null : null,
    code: api ? error.code ?? null : null,
    desc: api ? error.desc ?? null : null,
    payos: error instanceof PayOSError,
    api,
    notFound: error instanceof NotFoundError,
    unavailable: isPayOSUnavailableError(error),
  };
}

function erroringBody(makeError) {
  return new ReadableStream({
    pull(controller) {
      controller.error(makeError());
    },
  });
}

async function run(scenario) {
  const record = { requests: [], timeouts: [], sleeps: [] };
  const controllers = new Map();
  const steps = [...scenario.steps];
  const originalTimeout = AbortSignal.timeout;
  const originalRandom = Math.random;
  const originalNow = Date.now;
  AbortSignal.timeout = (ms) => {
    record.timeouts.push(ms);
    const controller = new AbortController();
    controllers.set(controller.signal, controller);
    return controller.signal;
  };
  Math.random = () => scenario.random ?? 0.4;
  Date.now = () => NOW;

  const abortForTimeout = (signal) => {
    controllers.get(signal).abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    return signal.reason;
  };
  const fakeFetch = async (url, init) => {
    record.requests.push({ url, method: init.method, headers: { ...init.headers }, body: init.body ?? null });
    const step = steps.shift();
    if (!step) throw new Error(`${scenario.name}: hết bước`);
    switch (step.kind) {
      case "network":
        throw new TypeError("fetch failed");
      case "timeout":
        throw abortForTimeout(init.signal);
      case "response":
        return new Response(step.body, { status: step.status, headers: step.headers });
      case "body-timeout":
        // Có header rồi mới hết giờ: như undici, thân lỗi với lý do của tín hiệu hết giờ.
        return new Response(erroringBody(() => abortForTimeout(init.signal)), { status: step.status });
      case "body-reset":
        // Mất kết nối giữa thân: undici báo TypeError "terminated".
        return new Response(erroringBody(() => new TypeError("terminated")), { status: step.status });
      default:
        throw new Error(`${scenario.name}: bước lạ ${step.kind}`);
    }
  };

  const clientOptions = scenario.client ?? JPOS_CLIENT;
  const client = new PayOS({
    ...CREDENTIALS,
    ...(clientOptions.partnerCode && { partnerCode: clientOptions.partnerCode }),
    baseURL: clientOptions.baseURL ?? undefined,
    ...(clientOptions.timeout !== undefined && { timeout: clientOptions.timeout }),
    ...(clientOptions.maxRetries !== undefined && { maxRetries: clientOptions.maxRetries }),
    logLevel: "warn",
    fetch: fakeFetch,
  });
  client.sleep = async (ms) => {
    record.sleeps.push(ms);
  };

  const { call } = scenario;
  let outcome;
  try {
    let result;
    if (call.method === "create") result = await client.paymentRequests.create(call.data, call.options);
    else if (call.method === "get") result = await client.paymentRequests.get(call.id, call.options);
    else result = await client.paymentRequests.cancel(call.id, call.reason, call.options);
    // Ghi kết quả bằng chính JSON.stringify: giữ thứ tự khóa của JavaScript, Infinity thành null.
    outcome = { resultJson: JSON.stringify(result) };
  } catch (error) {
    outcome = { error: describeError(error) };
  } finally {
    AbortSignal.timeout = originalTimeout;
    Math.random = originalRandom;
    Date.now = originalNow;
  }
  if (steps.length) throw new Error(`${scenario.name}: còn ${steps.length} bước chưa dùng`);
  return {
    name: scenario.name,
    client: {
      timeout: clientOptions.timeout ?? null,
      maxRetries: clientOptions.maxRetries ?? null,
      baseURL: clientOptions.baseURL ?? null,
      partnerCode: clientOptions.partnerCode ?? null,
    },
    random: scenario.random ?? 0.4,
    call,
    steps: scenario.steps,
    expected: { ...record, ...outcome },
  };
}

// Số ghi bằng `String()` để giữ NaN, Infinity (JSON biến cả hai thành null).
function jsCases() {
  const stringify = [
    "null", "true", "1.0", "-0", "0.1", "1e21", "1e-7", "123456789012345678", "1e400", String.raw`"\ud800"`,
    String.raw`"a\u0001\u001f\b\f\n\r\t\"\\\u007f 😀\udc00\ud83d"`,
    String.raw`{"b":1,"10":2,"2":3,"a":[1.0,null,"x"],"4294967295":4,"4294967294":5,"01":6,"-1":7}`,
    String.raw`{"__proto__":{"x":1},"k":{"k2":[{}]}}`, "[]", "{}", String.raw`[[[]],{"a":{}}]`,
  ].map((text) => ({ input: text, output: JSON.stringify(JSON.parse(text)) }));
  const parseFloatCases = [
    "2", "0", "0.25", "1.5abc", " 3", "\t\n4", "+5", "-1", ".5", "-.5", "5.", "1e3", "1e", "1e+", "1E-2x", "0x10",
    "Infinity", "-Infinityx", "+Infinity", "infinity", "abc", "", ".", "-", "1_000", "١٢", " 6", "﻿7",
    "1e999", "00012", "2026-12-10T04:00:03Z", "10 Dec 2026 04:00:05 GMT",
  ].map((text) => ({ input: text, output: String(parseFloat(text)) }));
  // Thư viện chỉ gọi Date.parse khi parseFloat ra NaN, tức chuỗi không bắt đầu bằng số: ngày HTTP có thứ, hay chữ.
  const dateParse = [
    "Thu, 10 Dec 2026 04:00:05 GMT", "Thu, 10 Dec 2026 11:00:05 +0700", "Thu, 10 Dec 2026 04:00:05 UTC",
    "Thu, 10 Dec 2026 04:00:05", "Thu, 01 Jan 2026 00:00:00 GMT", "Sat, 29 Feb 2028 23:59:59 GMT",
    "abc", "soon", "Thu, 10 Foo 2026 04:00:05 GMT",
  ].map((text) => ({ input: text, output: String(Date.parse(text)) }));
  return { stringify, parseFloat: parseFloatCases, dateParse };
}

async function main() {
  // Date.parse đọc ngày không có múi giờ theo giờ máy; Cloud Functions chạy UTC.
  if (new Date(0).getTimezoneOffset() !== 0) throw new Error("Chạy với TZ=UTC.");
  for (const name of ["PAYOS_BASE_URL", "PAYOS_PARTNER_CODE", "PAYOS_LOG"]) {
    if (process.env[name] !== undefined) throw new Error(`Bỏ biến ${name} trước khi chạy.`);
  }
  const list = [];
  for (const scenario of await scenarios()) {
    list.push(await run(scenario));
  }
  const names = new Set(list.map((item) => item.name));
  if (names.size !== list.length) throw new Error("Tên tình huống bị trùng.");
  const fixture = {
    source: {
      library: `@payos/node ${VERSION}`,
      node: process.version,
      generator: "JPOS functions/test/payosClientScenarios.js",
    },
    credentials: CREDENTIALS,
    now: NOW,
    jpos: { client: JPOS_CLIENT, status: STATUS_OPTIONS, reconcile: RECONCILE_OPTIONS, cancel: CANCEL_OPTIONS },
    scenarios: list,
    js: jsCases(),
  };
  fs.writeFileSync(output, `${JSON.stringify(fixture, null, 1)}\n`);
  const errors = list.filter((item) => item.expected.error).length;
  console.log(`Đã ghi ${list.length} tình huống (${errors} kết thúc bằng lỗi) vào ${output}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
