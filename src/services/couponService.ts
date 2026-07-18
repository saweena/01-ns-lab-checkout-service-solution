import { Coupon } from '../types';
import { Clock, systemClock } from '../lib/clock';
import { percentOf } from '../lib/money';

/**
 * Coupon -> discount (cents).
 *   - null coupon                        -> 0
 *   - expired (expiresAt <= now)         -> 0
 *   - invalid/unparseable expiresAt      -> 0 (fail closed)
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
  if (subtotalCents < coupon.minSubtotalCents) return 0;

  const raw = coupon.type === 'percent' ? percentOf(subtotalCents, coupon.value) : coupon.value;
  return Math.max(0, Math.min(raw, subtotalCents));
}
