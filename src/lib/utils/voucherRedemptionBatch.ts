import type { PosVoucherResolution } from "@/lib/types/voucher";

export const VOUCHER_BATCH_IDLE_MS = 10_000;
export const VOUCHER_DUPLICATE_WINDOW_MS = 3_000;

export function normalizeVoucherScan(rawCode: string): string {
  return rawCode
    .normalize("NFKC")
    .split(";", 1)[0]
    .trim()
    .toUpperCase();
}

export function isDuplicateVoucherScan(
  code: string,
  activeCodes: ReadonlySet<string>,
  recentCodes: ReadonlyMap<string, number>,
  now = Date.now(),
): boolean {
  if (activeCodes.has(code)) return true;
  const handledAt = recentCodes.get(code);
  return handledAt !== undefined && now - handledAt < VOUCHER_DUPLICATE_WINDOW_MS;
}

type VoucherOrderItem = { goodsId: string; quantity: number; quotedPrice: number };

export function aggregateVoucherProducts(
  vouchers: readonly PosVoucherResolution[],
): VoucherOrderItem[] {
  const items = new Map<string, VoucherOrderItem>();
  for (const { product } of vouchers) {
    const { goodsId, quantity, price } = product;
    const existing = items.get(goodsId);
    if (existing && existing.quotedPrice !== price) {
      throw new Error(`Giá ${product.goodsName} đã thay đổi. Vui lòng quét lại các voucher trong lô.`);
    }
    items.set(goodsId, {
      goodsId,
      quantity: (existing?.quantity ?? 0) + quantity,
      quotedPrice: price,
    });
  }
  return Array.from(items.values());
}
