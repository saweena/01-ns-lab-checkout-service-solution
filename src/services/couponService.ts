import { Coupon } from '../types';
import { Clock, systemClock } from '../lib/clock';
import { percentOf } from '../lib/money';
import { couponRepo } from '../repositories/couponRepo';
import { withLock } from '../lib/locks';

/**
 * Coupon -> discount (cents).
 *   - null coupon                        -> 0
 *   - expired (expiresAt <= now)         -> 0
 *   - invalid/unparseable expiresAt      -> 0 (fail closed)
 *   - redemption quota exhausted         -> 0 (fail closed, like expired)
 *   - subtotal < coupon.minSubtotalCents -> 0
 *   - 'percent' -> percentOf(subtotal, value) (rounded half-up)
 *   - 'fixed'   -> value (cents)
 *   - never exceeds the subtotal, never negative
 */
export function discountForCoupon(
  coupon: Coupon | null,
  subtotalCents: number,
  clock: Clock = systemClock,
): number {
  if (!coupon) return 0;
  const expiresAt = new Date(coupon.expiresAt).getTime();
  // Unparseable dates yield NaN; treat them as expired rather than never-expiring.
  if (Number.isNaN(expiresAt) || expiresAt <= clock.now().getTime()) return 0;

  // Redemption quota: once used up, the coupon fails closed (full price).
  const used = coupon.redeemedCount ?? 0;
  const cap = coupon.maxRedemptions ?? Infinity;
  if (used >= cap) return 0;

  if (subtotalCents < coupon.minSubtotalCents) return 0;

  const raw = coupon.type === 'percent' ? percentOf(subtotalCents, coupon.value) : coupon.value;
  return Math.max(0, Math.min(raw, subtotalCents));
}

/**
 * Record one successful use of a coupon (stateful).
 *
 * Serialized per `coupon:${code}` so concurrent checkouts can't lose an
 * increment to a read-check-write race. A missing coupon is a no-op.
 */
export async function redeemCoupon(code: string): Promise<void> {
  await withLock(`coupon:${code}`, async () => {
    const coupon = await couponRepo.get(code);
    if (!coupon) return;
    await couponRepo.put({ ...coupon, redeemedCount: (coupon.redeemedCount ?? 0) + 1 });
  });
}
