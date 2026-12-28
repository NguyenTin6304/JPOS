// =============================================================================
// Order Service — Giao tiếp với Firebase Cloud Functions
// =============================================================================
// Màn hình khách đồng bộ local-first giữa hai cửa sổ và không truy vấn tại đây.
// =============================================================================

import { withDeviceAuth } from "@/lib/services/deviceEnrollmentService";
import type {
  PosOrder,
  OrderStatus,
  OrderSyncStatus,
  OrderItem,
  OrderMemberSnapshot,
  PaymentMethod,
} from "@/lib/types/order";
import type { PosVoucherCodeFormat, PosVoucherResolution } from "@/lib/types/voucher";
import { posCallable, posCallableForKey } from "@/lib/firebase/posCallable";

// JJL step C phase 5.2: routing key of linking an HK order number (retryOrderSync
// with hkOrderNumber). The backend gives it only when it can ask HK.
const LINK_HK_ORDER_KEY = "getPosAuthSession:retryOrderSync:hkOrderNumber";

/**
 * Generate a unique local order ID using timestamp and a random suffix.
 * Format: ORD-{unix_seconds}-{3_digit_random}
 *
 * @example "ORD-1715420000-042"
 */
export function generateLocalOrderId(): string {
  const timestamp = Date.now();
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase();
  return `ORD-${timestamp}-${suffix}`;
}

interface OrderRequest {
  localOrderId: string;
  shopId: number;
  warehouseId: string;
  uid?: string;
  member?: OrderMemberSnapshot;
  items: Array<Pick<OrderItem, "goodsId" | "quantity"> & { quotedPrice?: number }>;
  voucherCodes?: string[];
  quotedTotalAmount?: number;
}

export async function resolveVoucher(
  code: string,
  warehouseId: string,
): Promise<PosVoucherResolution> {
  const callable = posCallable<
    { action: "resolveVoucher"; payload: { code: string; warehouseId: string } },
    PosVoucherResolution
  >("getPosAuthSession");
  const result = await callable(await withDeviceAuth({
    action: "resolveVoucher" as const,
    payload: { code, warehouseId },
  }));
  return result.data;
}

export async function listVoucherCodeFormats(warehouseId: string): Promise<PosVoucherCodeFormat[]> {
  const callable = posCallable<
    { action: "listVoucherCodeFormats"; payload: { warehouseId: string } },
    PosVoucherCodeFormat[]
  >("getPosAuthSession");
  const result = await callable(await withDeviceAuth({
    action: "listVoucherCodeFormats" as const,
    payload: { warehouseId },
  }));
  return result.data;
}

interface PreparedOrderResult {
  localOrderId: string;
  status: OrderStatus;
  totalAmount: number;
}

export interface CheckoutOrderResult extends PreparedOrderResult {
  syncStatus?: OrderSyncStatus | null;
  hkOrderNumber: string | null;
  paidAt: string | null;
}

export interface OrderSyncStatusResult {
  syncStatus?: OrderSyncStatus | null;
  localOrderId: string;
  hkOrderNumber: string | null;
  status: OrderStatus;
  totalAmount: number;
  lastError: string | null;
  updatedAt: string;
}

/** Create a Firebase draft through the authenticated backend. */
export async function prepareOrder(
  input: OrderRequest,
): Promise<PreparedOrderResult> {
  const callable = posCallable<
    { action: "prepareOrder"; payload: OrderRequest },
    PreparedOrderResult
  >(
    "getPosAuthSession",
  );
  const result = await callable(
    await withDeviceAuth({ action: "prepareOrder" as const, payload: input }),
  );
  return result.data;
}

/** Commit local payment without waiting for the remote China API. */
export async function checkoutOrder(
  input: OrderRequest & { paymentMethodId: PaymentMethod },
): Promise<CheckoutOrderResult> {
  const callable = posCallable<
    {
      action: "checkoutOrder";
      payload: OrderRequest & { paymentMethodId: PaymentMethod };
    },
    CheckoutOrderResult
  >("getPosAuthSession");
  const result = await callable(
    await withDeviceAuth({ action: "checkoutOrder" as const, payload: input }),
  );
  return result.data;
}

/** Read background synchronization status without direct Firestore access. */
export async function fetchOrderSyncStatus(
  localOrderId: string,
): Promise<OrderSyncStatusResult> {
  const callable = posCallable<
    {
      action: "getOrderStatus";
      payload: { localOrderId: string };
    },
    OrderSyncStatusResult
  >("getPosAuthSession");
  const result = await callable(await withDeviceAuth({
    action: "getOrderStatus" as const,
    payload: { localOrderId },
  }));
  return result.data;
}

/** Load the authoritative paid order used to render and print its receipt. */
export async function fetchOrderForReceipt(
  localOrderId: string,
): Promise<PosOrder> {
  const callable = posCallable<
    {
      action: "getOrder";
      payload: { localOrderId: string };
    },
    { order: PosOrder }
  >("getPosAuthSession");
  const result = await callable(await withDeviceAuth({
    action: "getOrder" as const,
    payload: { localOrderId },
  }));
  return result.data.order;
}

export interface OrderHistoryResult {
  orders: PosOrder[];
  refunds?: CloseoutRefund[];
  fetchedAt: string;
  reconciliationIncomplete?: boolean;
}

export interface CloseoutRefund {
  amount: number;
  paymentMethodId: string;
  paymentMethodName?: string;
}

export interface OrderHistoryQuery {
  accessKey?: string;
  warehouseId: string;
  startAt: string;
  endAt: string;
}

export type CloseoutAccountScope = "CURRENT_USER" | "ALL_USERS";

export interface CloseoutOrderQuery {
  startAt: string;
  endAt: string;
  warehouseId: string;
  scope: CloseoutAccountScope;
  purpose?: "VIEW" | "PRINT";
}

export async function fetchOrderHistory(
  query: OrderHistoryQuery,
): Promise<OrderHistoryResult> {
  const callable = posCallable<
    {
      action: "getOrders";
      payload: OrderHistoryQuery;
    },
    OrderHistoryResult
  >("getPosAuthSession");
  const result = await callable(await withDeviceAuth({
    action: "getOrders" as const,
    payload: query,
  }));
  return result.data;
}

export async function fetchCloseoutOrders(
  query: CloseoutOrderQuery,
): Promise<OrderHistoryResult> {
  const callable = posCallable<
    { action: "reconcile-closeout"; payload: CloseoutOrderQuery },
    OrderHistoryResult
  >("payosPayment");
  const result = await callable(await withDeviceAuth({
    action: "reconcile-closeout" as const,
    payload: query,
  }));
  const response: unknown = result.data;
  if (
    !response ||
    typeof response !== "object" ||
    !("orders" in response) ||
    !Array.isArray(response.orders) ||
    !("fetchedAt" in response) ||
    typeof response.fetchedAt !== "string"
  ) {
    throw new Error(
      "Cloud Function kết ca chưa được cập nhật. Vui lòng deploy Functions rồi tải lại ứng dụng.",
    );
  }
  return response as OrderHistoryResult;
}

export async function retryOrderSync(
  localOrderId: string,
  hkOrderNumber?: string,
): Promise<{ localOrderId: string; status: OrderStatus; queued: boolean }> {
  type Request = {
    action: "retryOrderSync";
    payload: { localOrderId: string; hkOrderNumber?: string };
  };
  type Result = { localOrderId: string; status: OrderStatus; queued: boolean };
  // JJL step C: linking an HK order number asks HK for that order first. It goes
  // to the JJL backend only when this device is routed for that case (its own
  // key, phase 5.2, given when the backend can ask HK); otherwise to Cloud
  // Functions, whatever the routing of retryOrderSync says.
  const callable = hkOrderNumber
    ? posCallableForKey<Request, Result>("getPosAuthSession", LINK_HK_ORDER_KEY)
    : posCallable<Request, Result>("getPosAuthSession");
  const result = await callable(await withDeviceAuth({
    action: "retryOrderSync" as const,
    payload: { localOrderId, ...(hkOrderNumber ? { hkOrderNumber } : {}) },
  }));
  return result.data;
}

export async function getOrdersByStatus(
  status: OrderStatus,
  warehouseId: string,
): Promise<PosOrder[]> {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const result = await fetchOrderHistory({
    warehouseId,
    startAt: start.toISOString(),
    endAt: end.toISOString(),
  });
  return result.orders.filter((order) => order.status === status);
}
