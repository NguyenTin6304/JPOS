"use client";

import { isTauri } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import {
  watchNativeDisplay,
  announceCustomerDisplayReady,
  listenCustomerDisplayState,
} from "@/lib/services/customerDisplayBridge";
import type { CustomerDisplayState } from "@/lib/types/customerDisplay";
import { createIdleCustomerDisplayState } from "@/lib/utils/customerDisplayState";

const STATE_REQUEST_INTERVAL_MS = 3_000;
const CONNECTION_TIMEOUT_MS = 9_000;

export function useCustomerDisplayState(): CustomerDisplayState {
  const [state, setState] = useState<CustomerDisplayState>(() =>
    createIdleCustomerDisplayState(),
  );

  useEffect(() => {
    if (isTauri()) {
      return watchNativeDisplay((snapshot) => {
        setState(snapshot ?? createIdleCustomerDisplayState("DISCONNECTED"));
      });
    }

    let isDisposed = false;
    let requesting = false;
    let stopListening: (() => void) | null = null;
    let responseDeadline = Date.now() + STATE_REQUEST_INTERVAL_MS;

    const requestState = async () => {
      if (requesting || isDisposed) return;
      requesting = true;
      try {
        if (!stopListening) {
          const stop = await listenCustomerDisplayState((nextState) => {
            if (isDisposed) return;
            responseDeadline = Date.now() + CONNECTION_TIMEOUT_MS;
            setState({ ...nextState, connectionStatus: "CONNECTED" });
          });
          if (isDisposed) {
            stop();
            return;
          }
          stopListening = stop;
        }
        await announceCustomerDisplayReady();
      } catch (error: unknown) {
        console.error("[Màn hình khách] Không thể kết nối cửa sổ thu ngân:", error);
      } finally {
        requesting = false;
      }
    };

    // A ready event can be missed while the cashier window is opening or navigating.
    const interval = window.setInterval(() => {
      if (Date.now() >= responseDeadline) {
        setState((current) => current.connectionStatus === "DISCONNECTED"
          ? current
          : createIdleCustomerDisplayState("DISCONNECTED"));
      }
      void requestState();
    }, STATE_REQUEST_INTERVAL_MS);
    void requestState();
    return () => {
      isDisposed = true;
      window.clearInterval(interval);
      stopListening?.();
    };
  }, []);

  return state;
}
