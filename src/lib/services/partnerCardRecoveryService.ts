import { withDeviceAuth } from "./deviceEnrollmentService";
import { toMemberServiceError } from "./memberService";
import type { PartnerCardRecoveryInput, PartnerCardRecoveryView } from "@/lib/types/partnerCardRecovery";
import { posCallable } from "@/lib/firebase/posCallable";

export async function fetchPartnerCardRecovery(action: "previewPartnerCardRecovery" | "confirmPartnerCardRecovery" | "fetchPartnerCardRecovery", input: PartnerCardRecoveryInput): Promise<PartnerCardRecoveryView> {
  try {
    const call = posCallable<unknown, { recovery: PartnerCardRecoveryView }>("getPosAuthSession");
    return (await call(await withDeviceAuth({ action, payload: input }))).data.recovery;
  } catch (error) { throw toMemberServiceError(error); }
}
export async function detectPartnerCardRecovery(input: PartnerCardRecoveryInput): Promise<PartnerCardRecoveryView | null> {
  try {
    const call = posCallable<unknown, { recovery: PartnerCardRecoveryView | null }>("getPosAuthSession");
    return (await call(await withDeviceAuth({ action: "detectPartnerCardRecovery", payload: input }))).data.recovery;
  } catch (error) { throw toMemberServiceError(error); }
}
