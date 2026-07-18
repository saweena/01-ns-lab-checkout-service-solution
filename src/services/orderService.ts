import { randomUUID } from 'crypto';
import { CartLine, Order } from '../types';
import { computeSubtotal, priceFromSubtotal } from './pricingService';
import { discountForCoupon, redeemCoupon } from './couponService';
import * as inventory from './inventoryService';
import { orderRepo } from '../repositories/orderRepo';
import { couponRepo } from '../repositories/couponRepo';
import { createAsyncStore } from '../repositories/asyncStore';
import { withLock } from '../lib/locks';
import { Clock, systemClock } from '../lib/clock';

export interface CheckoutInput {
  lines: CartLine[];
  couponCode?: string | null;
  idempotencyKey?: string;
}

interface IdempotencyRecord {
  key: string;
  orderId: string;
}

const idempotencyStore = createAsyncStore<IdempotencyRecord>((r) => r.key);

async function doCheckout(input: CheckoutInput): Promise<Order> {
  // 1) Resolve the coupon (unknown / missing code -> no discount).
  const coupon = input.couponCode ? (await couponRepo.get(input.couponCode)) ?? null : null;

  // 2) Price the cart with the coupon's discount.
  const subtotal = await computeSubtotal(input.lines);
  const discount = discountForCoupon(coupon, subtotal);
  const breakdown = priceFromSubtotal(subtotal, discount);

  // 3) Reserve stock, releasing anything already taken if a later line fails.
  const reserved: CartLine[] = [];
  for (const line of input.lines) {
    const ok = await inventory.reserve(line.sku, line.quantity);
    if (!ok) {
      for (const r of reserved) await inventory.release(r.sku, r.quantity);
      throw new Error(`insufficient stock for ${line.sku}`);
    }
    reserved.push(line);
  }

  // 4) Persist.
  const order: Order = {
    id: randomUUID(),
    lines: input.lines,
    breakdown,
    couponCode: coupon?.code ?? null,
    createdAt: new Date().toISOString(),
    status: 'confirmed',
  };
  await orderRepo.put(order);

  // Count the redemption only when the coupon actually applied, and only after
  // the order persisted. This lives in doCheckout (not checkout) so an
  // idempotent retry — which returns the original order before reaching here —
  // never double-counts.
  if (coupon && discount > 0) {
    await redeemCoupon(coupon.code);
  }
  return order;
}

/**
 * Check out a cart.
 *
 * Idempotency: when an Idempotency-Key is supplied, the whole operation is
 * serialized per key, and a key that already completed returns the ORIGINAL
 * order without touching stock again — safe retries, even concurrent ones.
 */
export async function checkout(input: CheckoutInput): Promise<Order> {
  if (!input.idempotencyKey) return doCheckout(input);

  const key = input.idempotencyKey;
  return withLock(`idem:${key}`, async () => {
    const existing = await idempotencyStore.get(key);
    if (existing) {
      const order = await orderRepo.get(existing.orderId);
      if (order) return order;
    }
    const order = await doCheckout(input);
    // Record the key only AFTER success, so a failed attempt can be retried.
    await idempotencyStore.put({ key, orderId: order.id });
    return order;
  });
}

/** Fetch an order by id, or throw `order not found` (-> 404). */
export async function getOrder(id: string): Promise<Order> {
  const order = await orderRepo.get(id);
  if (!order) throw new Error('order not found');
  return order;
}

/**
 * Cancel an order and restock every line.
 *
 * Serialized per `order:${id}` so the status check-then-act is atomic: two
 * concurrent cancels of the same order cannot both pass the guard and restock
 * twice (the mirror of the oversell bug). The status flips to 'cancelled' only
 * AFTER every line has been released, so a mid-way failure leaves it cancellable.
 */
export async function cancelOrder(id: string, clock: Clock = systemClock): Promise<Order> {
  return withLock(`order:${id}`, async () => {
    const order = await orderRepo.get(id);
    if (!order) throw new Error('order not found');
    if (order.status === 'cancelled') throw new Error('order already cancelled');

    for (const line of order.lines) {
      await inventory.release(line.sku, line.quantity);
    }

    const cancelled: Order = { ...order, status: 'cancelled', cancelledAt: clock.now().toISOString() };
    await orderRepo.put(cancelled);
    return cancelled;
  });
}
