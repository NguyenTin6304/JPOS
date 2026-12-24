import { listen } from "@tauri-apps/api/event";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type { CustomerDisplayState } from "@/lib/types/customerDisplay";

const STATE_CHANGED_EVENT = "customer-display-state-changed";
const BROWSER_CHANNEL_NAME = "jpos-customer-display-v1";
const STATE_CACHE_KEY = "jpos:customer-display-state:v1";
const READY_CACHE_KEY = "jpos:customer-display-ready:v1";
const CACHE_TTL_MS = 10_000;

interface StateEnvelope {
  version: 1;
  type: "STATE";
  sentAt: number;
  state: CustomerDisplayState;
}

interface ReadyEnvelope {
  version: 1;
  type: "READY";
  sentAt: number;
}

type BrowserEnvelope = StateEnvelope | ReadyEnvelope;
type StopListening = () => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStateEnvelope(value: unknown): value is StateEnvelope {
  if (!isRecord(value) || value.version !== 1 || value.type !== "STATE") {
    return false;
  }
  if (typeof value.sentAt !== "number" || !isRecord(value.state)) return false;
  return [
    "IDLE",
    "CART",
    "TRANSFER",
    "SUCCESS",
    "MEMBER_REVIEW",
    "MEMBER_SUCCESS",
  ].includes(
    String(value.state.mode),
  );
}

function createBrowserChannel(): BroadcastChannel | null {
  return typeof BroadcastChannel === "undefined"
    ? null
    : new BroadcastChannel(BROWSER_CHANNEL_NAME);
}

function readCachedState(): StateEnvelope | null {
  try {
    const raw = localStorage.getItem(STATE_CACHE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isStateEnvelope(parsed) || Date.now() - parsed.sentAt > CACHE_TTL_MS) {
      return null;
    }
    return parsed;
  } catch (error: unknown) {
    console.warn("[Màn hình khách] Không thể đọc snapshot trình duyệt:", error);
    return null;
  }
}

function writeBrowserEnvelope(key: string, envelope: BrowserEnvelope): void {
  try {
    localStorage.setItem(key, JSON.stringify(envelope));
  } catch (error: unknown) {
    console.warn("[Màn hình khách] Không thể lưu snapshot trình duyệt:", error);
  }

  const channel = createBrowserChannel();
  channel?.postMessage(envelope);
  channel?.close();
}

// A new main WebView document starts a new sequence, including after reload.
let revision = 0;

export async function publishCustomerDisplayState(
  state: CustomerDisplayState | null,
): Promise<void> {
  if (isTauri()) {
    await invoke("publish_customer_display", {
      session: Math.round(performance.timeOrigin * 1000),
      revision: ++revision,
      sentAt: Date.now(),
      payload: state,
    });
    return;
  }

  if (!state) return;
  writeBrowserEnvelope(STATE_CACHE_KEY, {
    version: 1,
    type: "STATE",
    sentAt: Date.now(),
    state,
  });
}

export async function listenCustomerDisplayReady(
  callback: () => void,
): Promise<StopListening> {
  const channel = createBrowserChannel();
  const onMessage = (event: MessageEvent<BrowserEnvelope>) => {
    if (event.data?.type === "READY") callback();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === READY_CACHE_KEY && event.newValue) callback();
  };
  channel?.addEventListener("message", onMessage);
  window.addEventListener("storage", onStorage);

  return () => {
    channel?.removeEventListener("message", onMessage);
    channel?.close();
    window.removeEventListener("storage", onStorage);
  };
}

export async function listenCustomerDisplayState(
  callback: (state: CustomerDisplayState) => void,
): Promise<StopListening> {
  let lastReceivedAt = 0;
  const receiveEnvelope = (value: unknown) => {
    if (!isStateEnvelope(value) || value.sentAt <= lastReceivedAt) return;
    lastReceivedAt = value.sentAt;
    callback(value.state);
  };
  const channel = createBrowserChannel();
  const onMessage = (event: MessageEvent<BrowserEnvelope>) => {
    receiveEnvelope(event.data);
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== STATE_CACHE_KEY || !event.newValue) return;
    try {
      receiveEnvelope(JSON.parse(event.newValue) as unknown);
    } catch (error: unknown) {
      console.warn("[Màn hình khách] Snapshot trình duyệt không hợp lệ:", error);
    }
  };
  channel?.addEventListener("message", onMessage);
  window.addEventListener("storage", onStorage);

  const cached = readCachedState();
  if (cached) receiveEnvelope(cached);

  return () => {
    channel?.removeEventListener("message", onMessage);
    channel?.close();
    window.removeEventListener("storage", onStorage);
  };
}

export async function announceCustomerDisplayReady(): Promise<void> {
  writeBrowserEnvelope(READY_CACHE_KEY, {
    version: 1,
    type: "READY",
    sentAt: Date.now(),
  });
}

interface NativeSnapshot {
  session: number;
  revision: number;
  payload: CustomerDisplayState | null;
  sentAt: number;
  ageMs: number;
}

type Version = [number, number];

function newer([session, revision]: Version, previous: Version) {
  return session > previous[0] || (session === previous[0] && revision > previous[1]);
}

const QR_TIMEOUT_MS = 5_000;
const CONNECTION_TIMEOUT_MS = 9_000;

export function watchNativeDisplay(
  receive: (state: CustomerDisplayState | null) => void,
): StopListening {
  let disposed = false;
  let stop: StopListening | undefined;
  let latest: Version = [0, 0];
  let applied: Version = [0, 0];
  let lastEvent = Date.now();
  let lastRead = -Infinity;
  let lastSubscription = -Infinity;
  let subscription = 0;
  let request = 0;
  let pending = false;
  let dirty = false;
  let deadline = Date.now() + 3_000;
  let timer: number | undefined;

  function expire() {
    window.clearTimeout(timer);
    timer = undefined;
    receive(null);
  }

  async function refresh() {
    if (disposed) return;
    const now = Date.now();
    if (pending && now - lastRead < 2_000) {
      dirty = true;
      return;
    }
    pending = true;
    dirty = false;
    lastRead = now;
    const id = ++request;
    try {
      const snapshot = await invoke<NativeSnapshot>("read_customer_display");
      if (disposed || request !== id) return;
      const version: Version = [snapshot.session, snapshot.revision];
      if (newer(latest, version) || !newer(version, applied)) return;
      applied = latest = version;
      const state = snapshot.payload;
      const timeout = state?.payment.qr ? QR_TIMEOUT_MS : CONNECTION_TIMEOUT_MS;
      // Reading the same cached value must never renew the cashier heartbeat.
      deadline = Math.min(snapshot.sentAt, now - snapshot.ageMs) + timeout;
      if (!state || deadline <= Date.now()) {
        expire();
        return;
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(expire, deadline - Date.now());
      receive({ ...state, connectionStatus: "CONNECTED" });
    } catch (error) {
      if (!disposed && id === request) console.warn("[Customer display] Read failed", error);
    } finally {
      if (!disposed && request === id) {
        pending = false;
        if (dirty) void refresh();
      }
    }
  }

  function subscribe() {
    const id = ++subscription;
    lastSubscription = Date.now();
    stop?.();
    stop = undefined;
    void listen<Version>(STATE_CHANGED_EVENT, ({ payload }) => {
      if (disposed || id !== subscription) return;
      lastEvent = Date.now();
      if (!newer(payload, latest)) return;
      latest = payload;
      void refresh();
    }).then((unlisten) => {
      if (disposed || id !== subscription) unlisten();
      else stop = unlisten;
    }).catch((error) => console.warn("[Customer display] Listen failed", error));
  }

  subscribe();
  timer = window.setTimeout(expire, 3_000);
  void refresh();
  const interval = window.setInterval(() => {
    const now = Date.now();
    if (timer !== undefined && now >= deadline) expire();
    if (now - lastRead >= 1_000) void refresh();
    if (now - lastEvent >= 6_000 && now - lastSubscription >= 6_000) subscribe();
  }, 1_000);
  return () => {
    disposed = true;
    window.clearInterval(interval);
    window.clearTimeout(timer);
    stop?.();
  };
}
