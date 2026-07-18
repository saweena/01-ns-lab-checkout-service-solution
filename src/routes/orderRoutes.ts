import { Router, Request, Response, NextFunction } from 'express';
import { checkout, getOrder, cancelOrder } from '../services/orderService';
import { CartLine } from '../types';

export const orderRouter = Router();

// POST /orders/checkout
// Dev track: read `couponCode` from the body and `Idempotency-Key` from headers.
orderRouter.post('/checkout', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const lines = (req.body?.lines ?? []) as CartLine[];
    const order = await checkout({
      lines,
      couponCode: req.body?.couponCode ?? null,
      idempotencyKey: req.header('Idempotency-Key') ?? undefined,
    });
    res.status(201).json(order);
  } catch (err) {
    next(err);
  }
});

// GET /orders/:id -> the order, or 404 order not found
orderRouter.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await getOrder(req.params.id));
  } catch (err) {
    next(err);
  }
});

// POST /orders/:id/cancel -> restock every line and mark the order cancelled.
// 404 order not found, 409 order already cancelled.
orderRouter.post('/:id/cancel', async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await cancelOrder(req.params.id));
  } catch (err) {
    next(err);
  }
});
