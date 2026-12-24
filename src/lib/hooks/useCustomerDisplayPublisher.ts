"use client";

import { useEffect, useRef } from "react";
import { useDisplayPublisher } from "./useDisplayPublisher";
import { selectVoucherDiscount, useCartStore } from "@/lib/stores/useCartStore";
import type { CustomerDisplayOrderSnapshot } from "@/lib/types/customerDisplay";
import type { PayOSCheckoutController } from "@/lib/types/payment";
import {
  createCustomerDisplayOrderSnapshot,
  createCustomerDisplayState,
} from "@/lib/utils/customerDisplayState";

export function useCustomerDisplayPublisher(
  payOSPayment: PayOSCheckoutController,
): void {
  const items = useCartStore((state) => state.items);
  const paymentMethod = useCartStore((state) => state.paymentMethod);
  const member = useCartStore((state) => state.member);
  const orderStatus = useCartStore((state) => state.currentOrderStatus);
  const discountAmount = useCartStore(selectVoucherDiscount);
  const lastOrderRef = useRef<CustomerDisplayOrderSnapshot | null>(null);
  const publish = useDisplayPublisher();
  const session = payOSPayment.session;
  const fixedTransfer = payOSPayment.fixedTransfer;
  const nextAction = payOSPayment.nextAction;
  const remainingSeconds = payOSPayment.remainingSeconds;
  const hasPaymentError = payOSPayment.errorMessage !== null;
  const isCartLocked = payOSPayment.isCartLocked;
  const isBusy = payOSPayment.isBusy;

  useEffect(() => {
    const currentOrder = createCustomerDisplayOrderSnapshot(
      items,
      paymentMethod,
      member,
      discountAmount,
    );
    if (currentOrder) lastOrderRef.current = currentOrder;
    const displayState = createCustomerDisplayState({
      items,
      paymentMethod,
      orderStatus,
      payment: {
        session,
        fixedTransfer,
        nextAction,
        remainingSeconds,
        hasError: hasPaymentError,
        isCartLocked,
        isBusy,
      },
      lastOrder: lastOrderRef.current,
      member,
      discountAmount,
    });
    void publish(displayState).catch((error: unknown) => {
      console.error("[Màn hình khách] Không thể gửi trạng thái:", error);
    });
  }, [
    publish,
    hasPaymentError,
    fixedTransfer,
    discountAmount,
    isBusy,
    isCartLocked,
    items,
    member,
    nextAction,
    orderStatus,
    paymentMethod,
    remainingSeconds,
    session,
  ]);
}
