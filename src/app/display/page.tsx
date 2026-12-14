"use client";

import { useEffect, useState } from "react";

import AdvertisingCarousel from "@/components/display/AdvertisingCarousel";
import CustomerOrderPanel from "@/components/display/CustomerOrderPanel";
import CustomerPaymentQr from "@/components/display/CustomerPaymentQr";
import MemberRegistrationDisplay from "@/components/display/MemberRegistrationDisplay";
import PaymentSuccessView from "@/components/display/PaymentSuccessView";
import { useCustomerDisplayAdvertisingSlides } from "@/lib/hooks/useCustomerDisplayAdvertisingSlides";
import { useCustomerDisplayAdvertisingBridge } from "@/lib/hooks/useCustomerDisplayAdvertisingBridge";
import { useCustomerPaymentCountdown } from "@/lib/hooks/useCustomerPaymentCountdown";
import { useCustomerDisplayState } from "@/lib/hooks/useCustomerDisplayState";
import { useCustomerDisplayControl } from "@/lib/hooks/useCustomerDisplayControl";
import { getCustomerDisplayCopy } from "@/lib/utils/customerDisplayI18n";

export default function CustomerDisplayPage() {
    useCustomerDisplayAdvertisingBridge();
    const state = useCustomerDisplayState();
    const control = useCustomerDisplayControl();
    const advertisingSlides = useCustomerDisplayAdvertisingSlides();
    const [dismissedSuccessKey, setDismissedSuccessKey] = useState<string | null>(null);
    const activeQr = state.mode === "TRANSFER" && state.payment.status === "AWAITING_PAYMENT"
        ? state.payment.qr
        : null;
    const remainingSeconds = useCustomerPaymentCountdown(activeQr);

    const successKey = state.mode === "SUCCESS" ? JSON.stringify(state.order) : null;

    useEffect(() => {
        document.documentElement.lang = control.language === "zh" ? "zh-CN" : control.language;
        return () => {
            document.documentElement.lang = "vi";
        };
    }, [control.language]);

    if (state.mode === "SUCCESS" && dismissedSuccessKey !== successKey) {
        return (
            <PaymentSuccessView
                key={successKey || "payment-success"}
                order={state.order}
                language={control.language}
                onTimeout={() => setDismissedSuccessKey(successKey)}
            />
        );
    }

    const isMemberMode = state.mode === "MEMBER_REVIEW" || state.mode === "MEMBER_SUCCESS";
    const contentLayout = (state.mode === "TRANSFER" || state.mode === "CART" || isMemberMode)
        ? "grid-cols-[minmax(0,1.35fr)_minmax(360px,0.65fr)]"
        : "grid-cols-1";

    return (
        <main className="flex h-screen flex-col overflow-hidden bg-[var(--color-background)]">
            {state.connectionStatus === "DISCONNECTED" ? (
                <div role="status" className="shrink-0 bg-[var(--color-background)] px-4 py-2 text-center text-sm text-[var(--color-text-primary)]">
                    {getCustomerDisplayCopy(control.language).cashierConnectionPending}
                </div>
            ) : null}
            <div className={`grid min-h-0 flex-1 gap-3 overflow-y-auto p-2 ${contentLayout}`}>
                <AdvertisingCarousel
                    slides={advertisingSlides}
                    pinnedSlideId={control.pinnedSlideId}
                />
                {state.mode === "CART" ? (
                    <CustomerOrderPanel order={state.order} language={control.language} />
                ) : null}
                {state.mode === "TRANSFER" ? (
                    <CustomerPaymentQr
                        order={state.order}
                        payment={state.payment}
                        remainingSeconds={remainingSeconds}
                        language={control.language}
                    />
                ) : null}
                {isMemberMode ? (
                    <div className="scrollbar-thin flex min-h-0 flex-col gap-3 overflow-y-auto">
                        <MemberRegistrationDisplay state={state} language={control.language} />
                        <div className="overflow-hidden min-h-0 flex-1">
                            {state.order ? <CustomerOrderPanel order={state.order} language={control.language} /> : null}
                        </div>
                    </div>
                ) : null}
            </div>
        </main>
    );
}
