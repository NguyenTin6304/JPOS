import type { OrderKind, OrderStatus } from "../types/order";

interface SyncGuardOrder {
  status: OrderStatus;
  orderKind?: OrderKind;
  paymentStatus?: string;
  syncStatus?: string;
  cancellationOperationId?: string | null;
  sendSaleToHk?: boolean;
}

export const REMOTE_ORDER_SYNC_TIMEOUT_MS = 5 * 60_000;
export const REMOTE_ORDER_SYNC_RETRY_LIMIT = 5;

export function paidOrderSyncStatus(order: Pick<SyncGuardOrder, "sendSaleToHk">) {
  return order.sendSaleToHk === false ? "SKIPPED" as const : "PENDING" as const;
}

export function localOnlySyncUpdate(order: Pick<SyncGuardOrder, "sendSaleToHk">) {
  return order.sendSaleToHk === false ? { syncStatus: "SKIPPED" as const } : {};
}

export function isRevenueEligibleOrder(order: SyncGuardOrder): boolean {
  if (order.syncStatus === "CANCELLED") return false;
  if (order.paymentStatus) {
    return order.paymentStatus !== "DRAFT" &&
      order.paymentStatus !== "REFUNDED";
  }
  return order.status !== "DRAFT";
}

const isCancellationLocked = (order: SyncGuardOrder): boolean =>
  Boolean(order.cancellationOperationId) ||
  ["REFUNDING", "REFUNDED", "REFUND_UNKNOWN"].includes(
    order.paymentStatus ?? "",
  ) ||
  order.syncStatus === "CANCELLED";

const canSynchronize = (order: SyncGuardOrder): boolean =>
  (order.orderKind ?? "STANDARD") !== "MEMBER_PACKAGE" &&
  order.sendSaleToHk !== false && order.syncStatus !== "SKIPPED" &&
  !isCancellationLocked(order);

/**
 * Remote synchronization starts only after a locally verified payment.
 * Creating or refreshing a PayOS QR keeps the order in DRAFT and returns false.
 */
export function shouldSynchronizeRemoteOrder(
  beforeStatus: OrderStatus,
  afterStatus: OrderStatus,
  orderKind: OrderKind = "STANDARD",
): boolean {
  return orderKind !== "MEMBER_PACKAGE" &&
    beforeStatus !== afterStatus &&
    afterStatus === "LOCAL_PAID";
}

/** Re-read guard used immediately before a worker claims the order. */
export function canClaimRemoteOrderSync(order: SyncGuardOrder): boolean {
  return order.status === "LOCAL_PAID" && canSynchronize(order);
}

/** Retry guards must match the same cancellation lock as the trigger worker. */
export function canQueueRemoteOrderRetry(order: SyncGuardOrder): boolean {
  return order.status === "SYNC_FAILED" && canSynchronize(order);
}

export function canContinueRemoteOrderSync(order: SyncGuardOrder): boolean {
  return order.status === "SYNCING" && canSynchronize(order);
}

export function canRecoverStaleRemoteOrderSync(
  order: SyncGuardOrder & { updatedAt: string },
  cutoff: string,
): boolean {
  return canContinueRemoteOrderSync(order) && order.updatedAt <= cutoff;
}
