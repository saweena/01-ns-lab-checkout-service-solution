import { checkout } from '../services/orderService';
import { productRepo } from '../repositories/productRepo';
import { orderRepo } from '../repositories/orderRepo';
import { couponRepo } from '../repositories/couponRepo';
import { available } from '../services/inventoryService';

beforeEach(async () => {
  await productRepo.seed([{ sku: 'BOOK', name: 'Paperback', priceCents: 1500, stock: 10 }]);
  await orderRepo.seed([]);
  await couponRepo.seed([
    { code: 'SAVE10', type: 'percent', value: 10, minSubtotalCents: 2000, expiresAt: '2027-01-01T00:00:00.000Z' },
    { code: 'EXPIRED', type: 'percent', value: 50, minSubtotalCents: 0, expiresAt: '2020-01-01T00:00:00.000Z' },
  ]);
});

describe('checkout + coupons', () => {
  it('applies a valid coupon to the breakdown', async () => {
    // 2 x 1500 = 3000; SAVE10 -> 300; taxable 2700; tax 189; total 2889
    const order = await checkout({ lines: [{ sku: 'BOOK', quantity: 2 }], couponCode: 'SAVE10' });
    expect(order.breakdown).toEqual({ subtotalCents: 3000, discountCents: 300, taxCents: 189, totalCents: 2889 });
    expect(order.couponCode).toBe('SAVE10');
  });

  it('ignores expired and unknown coupons (no discount)', async () => {
    const a = await checkout({ lines: [{ sku: 'BOOK', quantity: 1 }], couponCode: 'EXPIRED' });
    expect(a.breakdown.discountCents).toBe(0);
    const b = await checkout({ lines: [{ sku: 'BOOK', quantity: 1 }], couponCode: 'NOPE' });
    expect(b.breakdown.discountCents).toBe(0);
  });
});

describe('checkout + idempotency', () => {
  it('same key twice -> same order, stock reserved once', async () => {
    const first = await checkout({ lines: [{ sku: 'BOOK', quantity: 2 }], idempotencyKey: 'k1' });
    const second = await checkout({ lines: [{ sku: 'BOOK', quantity: 2 }], idempotencyKey: 'k1' });
    expect(second.id).toBe(first.id);
    expect(await available('BOOK')).toBe(8); // 10 - 2, once
    expect((await orderRepo.all()).length).toBe(1);
  });

  it('different keys -> different orders', async () => {
    const a = await checkout({ lines: [{ sku: 'BOOK', quantity: 1 }], idempotencyKey: 'kA' });
    const b = await checkout({ lines: [{ sku: 'BOOK', quantity: 1 }], idempotencyKey: 'kB' });
    expect(a.id).not.toBe(b.id);
    expect(await available('BOOK')).toBe(8);
  });

  it('STRETCH: concurrent same-key checkouts -> exactly one order', async () => {
    const [a, b] = await Promise.all([
      checkout({ lines: [{ sku: 'BOOK', quantity: 2 }], idempotencyKey: 'kc' }),
      checkout({ lines: [{ sku: 'BOOK', quantity: 2 }], idempotencyKey: 'kc' }),
    ]);
    expect(a.id).toBe(b.id);
    expect(await available('BOOK')).toBe(8);
    expect((await orderRepo.all()).length).toBe(1);
  });

  it('rolls back earlier reservations when a later line fails', async () => {
    await productRepo.seed([
      { sku: 'BOOK', name: 'Paperback', priceCents: 1500, stock: 10 },
      { sku: 'RARE', name: 'Rare', priceCents: 9000, stock: 0 },
    ]);
    await expect(
      checkout({ lines: [{ sku: 'BOOK', quantity: 3 }, { sku: 'RARE', quantity: 1 }] }),
    ).rejects.toThrow(/insufficient/);
    expect(await available('BOOK')).toBe(10); // rolled back
  });

  it('a failed attempt can be retried with the SAME key once stock is available', async () => {
    // The key is recorded only AFTER doCheckout succeeds. A first attempt that
    // fails must NOT burn the key: retrying it later has to be able to succeed.
    await productRepo.seed([
      { sku: 'BOOK', name: 'Paperback', priceCents: 1500, stock: 10 },
      { sku: 'RARE', name: 'Rare', priceCents: 9000, stock: 0 },
    ]);
    const lines = [{ sku: 'BOOK', quantity: 3 }, { sku: 'RARE', quantity: 1 }];

    await expect(checkout({ lines, idempotencyKey: 'kr' })).rejects.toThrow(/insufficient/);
    expect(await available('BOOK')).toBe(10); // rolled back, nothing consumed
    expect((await orderRepo.all()).length).toBe(0); // key was NOT recorded

    // Stock replenished -> the same key must now go through and create an order.
    await productRepo.seed([
      { sku: 'BOOK', name: 'Paperback', priceCents: 1500, stock: 10 },
      { sku: 'RARE', name: 'Rare', priceCents: 9000, stock: 5 },
    ]);
    const order = await checkout({ lines, idempotencyKey: 'kr' });
    expect(order.id).toBeTruthy();
    expect(await available('BOOK')).toBe(7);
    expect(await available('RARE')).toBe(4);
    expect((await orderRepo.all()).length).toBe(1);
  });

  it('STRETCH: 10 concurrent same-key checkouts -> exactly one order, reserved once', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        checkout({ lines: [{ sku: 'BOOK', quantity: 1 }], idempotencyKey: 'kN' }),
      ),
    );
    const ids = new Set(results.map((o) => o.id));
    expect(ids.size).toBe(1);
    expect(await available('BOOK')).toBe(9); // 10 - 1, once
    expect((await orderRepo.all()).length).toBe(1);
  });

  it('replaying a key returns the ORIGINAL order, ignoring a different payload', async () => {
    const first = await checkout({
      lines: [{ sku: 'BOOK', quantity: 2 }],
      couponCode: 'SAVE10',
      idempotencyKey: 'kp',
    });
    // Same key, different cart + no coupon: must echo the first order untouched.
    const second = await checkout({
      lines: [{ sku: 'BOOK', quantity: 5 }],
      idempotencyKey: 'kp',
    });
    expect(second.id).toBe(first.id);
    expect(second.breakdown).toEqual(first.breakdown);
    expect(second.couponCode).toBe('SAVE10');
    expect(await available('BOOK')).toBe(8); // only the first (qty 2) reserved
  });
});

describe('checkout + coupon redemption limit', () => {
  beforeEach(async () => {
    await productRepo.seed([{ sku: 'BOOK', name: 'Paperback', priceCents: 1500, stock: 20 }]);
    await orderRepo.seed([]);
    await couponRepo.seed([
      { code: 'CAP2', type: 'percent', value: 10, minSubtotalCents: 2000, expiresAt: '2027-01-01T00:00:00.000Z', maxRedemptions: 2 },
    ]);
  });

  it('stops discounting once the cap is reached', async () => {
    // qty 2 -> subtotal 3000, over the 2000 minimum -> CAP2 applies (300 off).
    const a = await checkout({ lines: [{ sku: 'BOOK', quantity: 2 }], couponCode: 'CAP2' });
    const b = await checkout({ lines: [{ sku: 'BOOK', quantity: 2 }], couponCode: 'CAP2' });
    const c = await checkout({ lines: [{ sku: 'BOOK', quantity: 2 }], couponCode: 'CAP2' });

    expect(a.breakdown.discountCents).toBe(300);
    expect(b.breakdown.discountCents).toBe(300);
    expect(c.breakdown.discountCents).toBe(0); // cap exhausted -> full price

    const coupon = await couponRepo.get('CAP2');
    expect(coupon?.redeemedCount).toBe(2);
  });

  it('does NOT re-count a redemption on an idempotent retry', async () => {
    const first = await checkout({ lines: [{ sku: 'BOOK', quantity: 2 }], couponCode: 'CAP2', idempotencyKey: 'kr1' });
    const retry = await checkout({ lines: [{ sku: 'BOOK', quantity: 2 }], couponCode: 'CAP2', idempotencyKey: 'kr1' });

    expect(retry.id).toBe(first.id);
    const coupon = await couponRepo.get('CAP2');
    expect(coupon?.redeemedCount).toBe(1); // counted once, not twice
  });

  it('does not consume quota when checkout throws', async () => {
    await productRepo.seed([
      { sku: 'BOOK', name: 'Paperback', priceCents: 1500, stock: 10 },
      { sku: 'RARE', name: 'Rare', priceCents: 9000, stock: 0 },
    ]);
    await expect(
      checkout({ lines: [{ sku: 'BOOK', quantity: 2 }, { sku: 'RARE', quantity: 1 }], couponCode: 'CAP2' }),
    ).rejects.toThrow(/insufficient/);

    const coupon = await couponRepo.get('CAP2');
    expect(coupon?.redeemedCount ?? 0).toBe(0); // never reached the redeem step
  });
});
