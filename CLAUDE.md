# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A checkout/orders service used as a teaching lab (Claude Code Bootcamp, Lab B — Dev + QA tracks). **This is the SOLUTION branch** (for instructors): every assignment is implemented, the build is clean, and all tests pass. The learner-facing branch ships `couponService` as a stub and `inventoryService` with a hidden concurrency bug and no tests. `SOLUTION.md` and `docs/ASSIGNMENTS.md` (both partly in Thai) describe what the students are meant to build; keep this branch in the "complete" state when editing.

## Commands

```bash
npm run build       # tsc -> dist/
npm run dev         # tsx watch, serves http://localhost:3000
npm test            # jest (ts-jest), all green on a fresh clone
npm run typecheck   # tsc --noEmit
npx jest src/__tests__/inventory.test.ts   # run a single test file
npx jest -t "oversell"                      # run tests matching a name
```

There is no lint step. `npm start` runs the compiled `dist/index.js` (build first).

## Architecture

Layered Express service, all state in-memory. Request flow: `routes/` → `services/` → `repositories/`.

- **Money is always integer cents** (`Cents` in `src/types.ts`). Never use floats for money. All rounding goes through `src/lib/money.ts` (`percentOf`, `taxOf` in pricing) and is half-up. Tax is 7% (`TAX_BPS = 700`) charged on `subtotal − discount`.
- **Repositories are deliberately async.** `src/repositories/asyncStore.ts` is a `Map`-backed store where every `get`/`put`/`all` awaits a `setTimeout(0)` tick. This is intentional — it forces read-check-write races to actually interleave so concurrency bugs are observable. `productRepo`, `orderRepo`, `couponRepo`, and the idempotency store are all instances of it. Data resets on process restart; `app.ts` seeds products and coupons.
- **`src/lib/locks.ts` (`withLock(key, fn)`) is the concurrency primitive.** A per-key async mutex: same key runs strictly serially, different keys run independently, and one failure doesn't poison the queue. It underpins both critical fixes below — reach for it rather than inventing new synchronization.

### The two things that make this codebase interesting

1. **Inventory has no oversell (QA track).** `inventoryService.reserve/release` wrap their read-check-write in `withLock('sku:${sku}')`. Without the lock, two concurrent reservations of the last unit both read the same stock and both succeed. Any change to inventory that reintroduces an unguarded check-then-act across an `await` is a regression — see the race tests in `src/__tests__/inventory.test.ts` (2-way and 10-way).

2. **Checkout is idempotent (Dev track).** `orderService.checkout` serializes per `Idempotency-Key` with `withLock('idem:${key}')`. Order of operations matters and is load-bearing:
   - Check the idempotency store **before** doing work; a hit returns the *original* order and does **not** reserve stock again.
   - Record the key **only after** `doCheckout` succeeds, so a failed attempt can be retried with the same key.
   - `doCheckout` reserves stock line-by-line and **rolls back** (releases) already-reserved lines if a later line fails.

   Coupon resolution → pricing also happens here: `discountForCoupon` (in `couponService`) computes the discount, which is passed into `priceCart` and clamped so it never exceeds subtotal.

## Conventions

- Services export plain async functions (not classes); `inventory` and pricing are imported as namespaces/functions.
- Time-dependent logic (coupon expiry) takes an injectable `Clock` (`src/lib/clock.ts`); use `fixedClock(iso)` in tests rather than mocking `Date`.
- Errors are thrown from services and translated to HTTP by `src/middleware/errorHandler.ts`; routes just `next(err)`.
- Tests live in `src/__tests__/`, use `supertest` for HTTP-level tests, and rely on `repo.seed(...)` to set fixtures. Keep the suite green — when fixing a bug, fix the code, not the test that catches it.
