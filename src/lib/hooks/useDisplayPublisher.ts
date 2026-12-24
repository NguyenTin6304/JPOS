"use client";

import { useCallback, useEffect, useRef } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { useAuth } from "@/lib/contexts/AuthContext";
import {
  listenCustomerDisplayReady,
  publishCustomerDisplayState,
} from "@/lib/services/customerDisplayBridge";
import type { CustomerDisplayState } from "@/lib/types/customerDisplay";
import { createIdleCustomerDisplayState } from "@/lib/utils/customerDisplayState";

function reportError(error: unknown) {
  console.error("[Customer display] Publish failed", error);
}

// Only the active checkout/member screen may keep a snapshot alive.
export function useDisplayPublisher(enabled = true) {
  const { user, userDoc, effectiveWarehouseId, isLoading, needsWarehouseSelection } = useAuth();
  const owner = enabled && user && userDoc && effectiveWarehouseId && !isLoading && !needsWarehouseSelection
    ? JSON.stringify([user.uid, effectiveWarehouseId])
    : null;
  const latest = useRef<CustomerDisplayState | null>(null);

  useEffect(() => {
    if (!owner) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    const resend = () => {
      if (!disposed && latest.current) {
        void publishCustomerDisplayState(latest.current).catch(reportError);
      }
    };
    if (isTauri()) {
      // A full heartbeat also repairs a lost write, without a READY event.
      const interval = window.setInterval(resend, 2_000);
      stop = () => window.clearInterval(interval);
    } else {
      void listenCustomerDisplayReady(resend).then((unlisten) => {
        if (disposed) unlisten();
        else stop = unlisten;
      }).catch(reportError);
    }
    return () => {
      disposed = true;
      stop?.();
      latest.current = null;
      void publishCustomerDisplayState(isTauri() ? null : createIdleCustomerDisplayState()).catch(reportError);
    };
  }, [owner]);

  return useCallback(async (state: CustomerDisplayState) => {
    if (!owner) return;
    latest.current = state;
    await publishCustomerDisplayState(state);
  }, [owner]);
}
