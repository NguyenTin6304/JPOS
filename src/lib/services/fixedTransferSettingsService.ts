import type {
  FixedTransferSettings,
  FixedTransferSettingsInput,
} from "@/lib/types/paymentSettings";
import { loadDeviceCredential, withDeviceAuth } from "@/lib/services/deviceEnrollmentService";
import { cachePaymentSettings, loadCachedPaymentSettings } from "@/lib/services/paymentSettingsCacheService";
import { posCallable } from "@/lib/firebase/posCallable";

export async function getFixedTransferSettings(
  warehouseId: string,
): Promise<FixedTransferSettings | null> {
  const credential = await loadDeviceCredential();
  if (!credential) {
    throw new Error("Máy POS chưa được kích hoạt trên JPULSE.");
  }
  const callable = posCallable<
    {
      action: "get-fallback-settings";
      payload: { warehouseId: string };
    },
    { settings: FixedTransferSettings | null }
  >("payosPayment");
  try {
    const result = await callable(await withDeviceAuth({
      action: "get-fallback-settings" as const,
      payload: { warehouseId },
    }));
    if (result.data.settings) cachePaymentSettings(result.data.settings);
    return result.data.settings;
  } catch (error) {
    const cached = loadCachedPaymentSettings(credential.device_id, warehouseId);
    if (cached) return cached;
    throw error;
  }
}

export async function saveFixedTransferSettings(
  input: FixedTransferSettingsInput,
): Promise<FixedTransferSettings> {
  const callable = posCallable<
    {
      action: "save-fallback-settings";
      payload: FixedTransferSettingsInput;
    },
    { settings: FixedTransferSettings }
  >("payosPayment");
  const result = await callable(await withDeviceAuth({
    action: "save-fallback-settings" as const,
    payload: input,
  }));
  cachePaymentSettings(result.data.settings);
  return result.data.settings;
}
