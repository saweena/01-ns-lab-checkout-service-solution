import supertest from 'supertest';
import { checkout, getOrder, cancelOrder } from '../services/orderService';
import { productRepo } from '../repositories/productRepo';
import { orderRepo } from '../repositories/orderRepo';
import { available } from '../services/inventoryService';
import { fixedClock } from '../lib/clock';
import { createApp } from '../app';

beforeEach(async () => {
  await productRepo.seed([{ sku: 'BOOK', name: 'Paperback', priceCents: 1500, stock: 5 }]);
  await orderRepo.seed([]);
});

describe('checkout', () => {
  it('prices, reserves stock and persists the order', async () => {
    const order = await checkout({ lines: [{ sku: 'BOOK', quantity: 2 }] });
    expect(order.breakdown).toEqual({ subtotalCents: 3000, discountCents: 0, taxCents: 210, totalCents: 3210 });
    expect(await available('BOOK')).toBe(3);
    expect(await orderRepo.get(order.id)).toBeTruthy();
  });

  it('rejects when stock is insufficient', async () => {
    await expect(checkout({ lines: [{ sku: 'BOOK', quantity: 99 }] })).rejects.toThrow(/insufficient/);
  });

  it('stamps a fresh order as confirmed', async () => {
    const order = await checkout({ lines: [{ sku: 'BOOK', quantity: 1 }] });
    expect(order.status).toBe('confirmed');
    expect(order.cancelledAt ?? null).toBeNull();
  });
});

describe('getOrder', () => {
  it('returns a stored order', async () => {
    const order = await checkout({ lines: [{ sku: 'BOOK', quantity: 1 }] });
    expect((await getOrder(order.id)).id).toBe(order.id);
  });

  it('throws for an unknown id', async () => {
    await expect(getOrder('nope')).rejects.toThrow(/order not found/);
  });
});

describe('cancelOrder', () => {
  it('restocks every line and marks the order cancelled', async () => {
    const order = await checkout({ lines: [{ sku: 'BOOK', quantity: 2 }] });
    expect(await available('BOOK')).toBe(3);

    const cancelled = await cancelOrder(order.id, fixedClock('2026-07-18T10:00:00.000Z'));
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancelledAt).toBe('2026-07-18T10:00:00.000Z');
    expect(await available('BOOK')).toBe(5); // stock restored
  });

  it('rejects a double cancel and does not restock twice', async () => {
    const order = await checkout({ lines: [{ sku: 'BOOK', quantity: 2 }] });
    await cancelOrder(order.id);
    await expect(cancelOrder(order.id)).rejects.toThrow(/already cancelled/);
    expect(await available('BOOK')).toBe(5); // restored once, not 7
  });

  it('throws for an unknown id', async () => {
    await expect(cancelOrder('nope')).rejects.toThrow(/order not found/);
  });

  it('CONCURRENCY: two racing cancels -> exactly one succeeds, restocked once', async () => {
    const order = await checkout({ lines: [{ sku: 'BOOK', quantity: 2 }] });
    const results = await Promise.allSettled([cancelOrder(order.id), cancelOrder(order.id)]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    expect(fulfilled.length).toBe(1);
    expect(await available('BOOK')).toBe(5); // released exactly once, never 7
  });
});

describe('cancel over HTTP', () => {
  it('POST /orders/:id/cancel returns 200 then 409 on replay', async () => {
    const app = await createApp(); // re-seeds products: MUG stock 4
    const client = supertest(app);

    const created = await client.post('/orders/checkout').send({ lines: [{ sku: 'MUG', quantity: 2 }] });
    expect(created.status).toBe(201);
    const id = created.body.id;

    const first = await client.post(`/orders/${id}/cancel`);
    expect(first.status).toBe(200);
    expect(first.body.status).toBe('cancelled');

    const second = await client.post(`/orders/${id}/cancel`);
    expect(second.status).toBe(409);
    expect(second.body.error).toMatch(/already cancelled/);

    const missing = await client.post('/orders/does-not-exist/cancel');
    expect(missing.status).toBe(404);
  });
});
