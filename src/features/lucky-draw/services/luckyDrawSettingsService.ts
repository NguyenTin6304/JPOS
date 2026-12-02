import { withDeviceAuth } from "@/lib/services/deviceEnrollmentService";
import type {
  LuckyDrawSettings,
  LuckyDrawSettingsInput,
} from "@/features/lucky-draw/types/luckyDraw";
import { posCallable } from "@/lib/firebase/posCallable";

export async function getLuckyDrawSettings(
  warehouseId: string,
): Promise<LuckyDrawSettings | null> {
  const callable = posCallable<
    { action: "getLuckyDrawSettings"; payload: { warehouseId: string } },
    { settings: LuckyDrawSettings | null }
  >("getPosAuthSession");
  const result = await callable(await withDeviceAuth({
    action: "getLuckyDrawSettings" as const,
    payload: { warehouseId },
  }));
  return result.data.settings;
}

export async function saveLuckyDrawSettings(
  input: LuckyDrawSettingsInput,
): Promise<LuckyDrawSettings> {
  const callable = posCallable<
    { action: "saveLuckyDrawSettings"; payload: LuckyDrawSettingsInput },
    { settings: LuckyDrawSettings }
  >("getPosAuthSession");
  const result = await callable(await withDeviceAuth({
    action: "saveLuckyDrawSettings" as const,
    payload: input,
  }));
  return result.data.settings;
}
