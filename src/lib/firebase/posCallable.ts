// =============================================================================
// Callable routing between Cloud Functions and the JJL backend (JJL step C)
// =============================================================================
// posCallable(name) replaces httpsCallable(functions, name). It returns the
// same HttpsCallable, so request data, results and FirebaseError codes stay
// exactly as they are today.
//
// - Builds without NEXT_PUBLIC_POS_BACKEND_URL behave exactly as before: every
//   call goes to Cloud Functions and the backend is never contacted.
// - With the URL set, the backend tells each device which calls it should send
//   there (getPosRouting, refreshed every refreshSeconds). A routing key is the
//   function name, or "<function>:<action>" when data carries a string action;
//   "getPosAuthSession" alone is the session call. Routed calls go to
//   <backend>/pos/callable/<function> through httpsCallableFromURL, i.e. the
//   same callable protocol, Firebase ID token included.
// - If routing cannot be fetched, every call goes to Cloud Functions; routing is
//   retried a minute later. The first call waits at most FIRST_ROUTING_WAIT_MS
//   for routing; later calls never wait (stale routing is used while it
//   refreshes).
// - A call that went to the backend is never retried on Cloud Functions: a write
//   whose response was lost may already have run. The route only changes on the
//   next routing refresh.
// - isPosRouted(key) gives other routes the same answer, e.g. the payment status
//   stream "posEvents:payment-status" (paymentStatusService.ts, JJL step C
//   phase 3).
// - posCallableForKey(name, key) routes by an explicit key, for a call that
//   needs more on the backend than its action does, e.g. linking an HK order
//   number (orderService.ts, JJL step C phase 5.2).
// =============================================================================

import {
    httpsCallable,
    httpsCallableFromURL,
    type HttpsCallable,
    type HttpsCallableOptions,
} from "firebase/functions";
import { functions } from "@/lib/firebase/client";
import { loadDeviceCredential } from "@/lib/services/deviceEnrollmentService";

const BACKEND_URL = (process.env.NEXT_PUBLIC_POS_BACKEND_URL ?? "").trim().replace(/\/+$/, "");
const ROUTING_TIMEOUT_MS = 3_000;
const FIRST_ROUTING_WAIT_MS = 1_500;
const FAILED_ROUTING_RETRY_MS = 60_000;
const DEFAULT_REFRESH_SECONDS = 300;
const NO_KEYS: ReadonlySet<string> = new Set();

interface RoutingResult {
    keys?: unknown;
    refreshSeconds?: unknown;
}

let routing: { keys: ReadonlySet<string>; expiresAt: number } | null = null;
let pendingRouting: Promise<ReadonlySet<string>> | null = null;

/** "<function>" or "<function>:<action>" for calls whose data has a string action. */
export function posRoutingKey(name: string, data: unknown): string {
    const action =
        data && typeof data === "object" ? (data as { action?: unknown }).action : undefined;
    return typeof action === "string" ? `${name}:${action}` : name;
}

async function fetchRouting(): Promise<ReadonlySet<string>> {
    try {
        const credential = await loadDeviceCredential();
        if (!credential) throw new Error("POS device is not enrolled");
        // Routing is not a secret: only the device id is sent, never the credential.
        const getRouting = httpsCallableFromURL<{ device_auth: { device_id: string } }, RoutingResult>(
            functions,
            `${BACKEND_URL}/pos/callable/getPosRouting`,
            { timeout: ROUTING_TIMEOUT_MS },
        );
        const { data } = await getRouting({ device_auth: { device_id: credential.device_id } });
        const keys = Array.isArray(data.keys)
            ? data.keys.filter((key): key is string => typeof key === "string")
            : [];
        const seconds =
            typeof data.refreshSeconds === "number" && data.refreshSeconds > 0
                ? data.refreshSeconds
                : DEFAULT_REFRESH_SECONDS;
        routing = { keys: new Set(keys), expiresAt: Date.now() + seconds * 1000 };
    } catch {
        routing = { keys: NO_KEYS, expiresAt: Date.now() + FAILED_ROUTING_RETRY_MS };
    }
    return routing.keys;
}

function refreshRouting(): Promise<ReadonlySet<string>> {
    pendingRouting ??= fetchRouting().finally(() => {
        pendingRouting = null;
    });
    return pendingRouting;
}

function waitAtMost(
    promise: Promise<ReadonlySet<string>>,
    milliseconds: number,
): Promise<ReadonlySet<string>> {
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(NO_KEYS), milliseconds);
        promise.then((keys) => {
            clearTimeout(timer);
            resolve(keys);
        });
    });
}

async function routedKeys(): Promise<ReadonlySet<string>> {
    if (routing && Date.now() < routing.expiresAt) return routing.keys;
    const refreshed = refreshRouting();
    if (routing) return routing.keys;
    return waitAtMost(refreshed, FIRST_ROUTING_WAIT_MS);
}

/** The JJL backend URL of this build, or "" when the build has none. */
export function posBackendUrl(): string {
    return BACKEND_URL;
}

/**
 * Whether the backend told this device to use it for `key` (same routing as
 * posCallable). Always false, without any request, in builds without the
 * backend URL. Used for non-callable routes such as "posEvents:payment-status".
 */
export async function isPosRouted(key: string): Promise<boolean> {
    if (!BACKEND_URL) return false;
    return (await routedKeys()).has(key);
}

function routedCallable<RequestData, ResponseData>(
    name: string,
    keyOf: (data: RequestData | null | undefined) => string,
    options?: HttpsCallableOptions,
): HttpsCallable<RequestData, ResponseData> {
    const firebaseCall = httpsCallable<RequestData, ResponseData>(functions, name, options);
    if (!BACKEND_URL) return firebaseCall;

    const backendCall = httpsCallableFromURL<RequestData, ResponseData>(
        functions,
        `${BACKEND_URL}/pos/callable/${name}`,
        options,
    );
    const call = (async (data?: RequestData | null) => {
        const keys = await routedKeys();
        return (keys.has(keyOf(data)) ? backendCall : firebaseCall)(data);
    }) as HttpsCallable<RequestData, ResponseData>;
    // Streaming callables are not routed.
    call.stream = firebaseCall.stream;
    return call;
}

export function posCallable<RequestData = unknown, ResponseData = unknown>(
    name: string,
    options?: HttpsCallableOptions,
): HttpsCallable<RequestData, ResponseData> {
    return routedCallable<RequestData, ResponseData>(name, (data) => posRoutingKey(name, data), options);
}

/**
 * Like posCallable, but the call goes to the backend only when the device is
 * routed for `key`, whatever the routing of "<function>:<action>" says.
 */
export function posCallableForKey<RequestData = unknown, ResponseData = unknown>(
    name: string,
    key: string,
    options?: HttpsCallableOptions,
): HttpsCallable<RequestData, ResponseData> {
    return routedCallable<RequestData, ResponseData>(name, () => key, options);
}

// Fetch routing as soon as the app loads, so the first login already knows where to go.
if (BACKEND_URL && typeof window !== "undefined") {
    void refreshRouting();
}
