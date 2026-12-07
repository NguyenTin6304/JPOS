import { doc, onSnapshot } from "firebase/firestore";
import { auth, db } from "@/lib/firebase/client";
import { POS_CLIENT_COLLECTIONS } from "@/lib/firebase/collections";
import { withDeviceAuth } from "@/lib/services/deviceEnrollmentService";
import type { OrderStatus, PayOSPaymentStatus, PaymentVerificationStatus } from "@/lib/types/order";
import { isPosRouted, posBackendUrl, posCallable } from "@/lib/firebase/posCallable";

export interface PaymentStatusSnapshot {
  confirmationSource?: "WEBHOOK" | "API_CHECK" | "MANUAL" | null;
  localOrderId: string;
  orderCode: number | null;
  orderStatus: OrderStatus;
  paymentStatus: PayOSPaymentStatus | null;
  paymentVerificationStatus?: PaymentVerificationStatus;
  providerConfirmedAt?: string | null;
  paidAt: string | null;
  updatedAt: string;
}

export interface PaymentWatch {
  watchId: string;
  expiresAt: string;
}

// JJL step C, phase 3: devices routed to this key read the same payment status
// from the JJL backend over Server-Sent Events instead of Firestore.
export const PAYMENT_STATUS_EVENTS_KEY = "posEvents:payment-status";
const EVENTS_RETRY_MIN_MS = 1_000;
const EVENTS_RETRY_MAX_MS = 30_000;
// The backend pings every 15 seconds; three missed pings means the connection is gone.
const EVENTS_SILENCE_MS = 45_000;

export async function createPaymentWatch(localOrderId: string): Promise<PaymentWatch> {
  const request = await withDeviceAuth({ action: "watch", payload: { localOrderId } });
  const result = await posCallable<typeof request, PaymentWatch>("payosPayment")(request);
  return result.data;
}

/**
 * Calls onStatus with each authoritative payment status, and onHealth with
 * whether realtime updates are flowing (the payment timer polls while they are
 * not). Builds without the JJL backend, and calls without localOrderId, listen
 * to Firestore exactly as before. Otherwise the routing decides: the backend
 * stream for routed devices, Firestore for the rest.
 */
export function watchPaymentStatus(
  watchId: string,
  onStatus: (snapshot: PaymentStatusSnapshot) => void,
  onHealth: (healthy: boolean) => void,
  localOrderId?: string,
): () => void {
  if (!localOrderId || !posBackendUrl()) return watchFirestorePaymentStatus(watchId, onStatus, onHealth);

  const controller = new AbortController();
  let stopFirestore: (() => void) | undefined;
  void (async () => {
    let retryMs = EVENTS_RETRY_MIN_MS;
    while (!controller.signal.aborted) {
      // Checked before every connection, so a device taken off the backend goes back to Firestore.
      if (!(await isPosRouted(PAYMENT_STATUS_EVENTS_KEY))) {
        if (!controller.signal.aborted) stopFirestore = watchFirestorePaymentStatus(watchId, onStatus, onHealth);
        return;
      }
      const received = await readPaymentStatusEvents(watchId, localOrderId, onStatus, onHealth, controller.signal);
      if (controller.signal.aborted) return;
      onHealth(false);
      retryMs = received ? EVENTS_RETRY_MIN_MS : Math.min(retryMs * 2, EVENTS_RETRY_MAX_MS);
      await delay(retryMs, controller.signal);
    }
  })();
  return () => {
    controller.abort();
    stopFirestore?.();
  };
}

function watchFirestorePaymentStatus(
  watchId: string,
  onStatus: (snapshot: PaymentStatusSnapshot) => void,
  onHealth: (healthy: boolean) => void,
): () => void {
  return onSnapshot(doc(db, POS_CLIENT_COLLECTIONS.paymentStatus, watchId),
    { includeMetadataChanges: true },
    (snapshot) => {
      const authoritative = snapshot.exists() && !snapshot.metadata.fromCache && !snapshot.metadata.hasPendingWrites;
      onHealth(authoritative);
      if (authoritative) onStatus(snapshot.data() as PaymentStatusSnapshot);
    },
    (error) => {
      console.warn("[PayOS] Realtime không khả dụng; dùng kiểm tra dự phòng", error.code);
      onHealth(false);
    },
  );
}

/**
 * One connection to POST <backend>/pos/events (callable-shaped body, cashier
 * token in Authorization). Resolves when the stream ends, fails, goes silent or
 * is stopped, with whether any status arrived. Never throws.
 */
async function readPaymentStatusEvents(
  watchId: string,
  localOrderId: string,
  onStatus: (snapshot: PaymentStatusSnapshot) => void,
  onHealth: (healthy: boolean) => void,
  signal: AbortSignal,
): Promise<boolean> {
  const connection = new AbortController();
  const abort = () => connection.abort();
  signal.addEventListener("abort", abort);
  let silence: ReturnType<typeof setTimeout> | undefined;
  const heard = () => {
    clearTimeout(silence);
    silence = setTimeout(abort, EVENTS_SILENCE_MS);
  };
  let received = false;
  try {
    const user = auth.currentUser;
    if (!user) return false;
    const [token, data] = await Promise.all([user.getIdToken(), withDeviceAuth({ localOrderId, watchId })]);
    if (signal.aborted) return false;
    heard();
    const response = await fetch(`${posBackendUrl()}/pos/events`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ data }),
      cache: "no-store",
      signal: connection.signal,
    });
    if (!response.ok || !response.body) {
      console.warn("[PayOS] Máy chủ JJL không mở luồng trạng thái thanh toán; dùng kiểm tra dự phòng", response.status);
      return false;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return received;
      heard();
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const event = parseServerSentEvent(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
        if (event?.name !== "payment-status") continue;
        received = true;
        onHealth(true);
        onStatus(JSON.parse(event.data) as PaymentStatusSnapshot);
      }
    }
  } catch (error: unknown) {
    if (!signal.aborted) {
      console.warn(
        "[PayOS] Luồng trạng thái thanh toán từ máy chủ JJL bị ngắt; dùng kiểm tra dự phòng",
        error instanceof Error ? error.name : error,
      );
    }
    return received;
  } finally {
    clearTimeout(silence);
    signal.removeEventListener("abort", abort);
    connection.abort();
  }
}

/** One event block of a text/event-stream ("\n"-separated lines); comments (pings) and blocks without data give null. */
export function parseServerSentEvent(block: string): { name: string; data: string } | null {
  let name = "message";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") name = value;
    else if (field === "data") data.push(value);
  }
  return data.length > 0 ? { name, data: data.join("\n") } : null;
}

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    signal.addEventListener("abort", done);
  });
}
