import { Request, Response, NextFunction } from 'express';

// Sentinel error messages thrown by services -> HTTP status. Anything not
// listed falls back to 400 (bad request), e.g. `insufficient stock`.
const STATUS_BY_MESSAGE: Record<string, number> = {
  'order not found': 404,
  'order already cancelled': 409,
};

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  const message = err instanceof Error ? err.message : 'internal server error';
  res.status(STATUS_BY_MESSAGE[message] ?? 400).json({ error: message });
}
