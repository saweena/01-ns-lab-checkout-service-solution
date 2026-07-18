# Feature: Coupon Redemption Limit (จำกัดจำนวนครั้งใช้คูปอง)

> Feature design เล็ก ๆ ที่ทำงานข้ามไฟล์ `routes → services → repositories`
> ธีมหลัก: enforce limit ด้วย `withLock` + ต้องเข้ากันได้กับ idempotency ของ checkout

## 1. Overview

เพิ่ม field `maxRedemptions` ให้คูปอง และนับ `redeemedCount` ทุกครั้งที่ checkout สำเร็จ
เมื่อยอดใช้ครบโควตา คูปองจะให้ส่วนลด `0` (fail closed แบบเดียวกับคูปองหมดอายุ) — ผู้ใช้ยัง
checkout ได้ แต่ในราคาเต็ม

## 2. Motivation

- ตอนนี้ `discountForCoupon` เป็น **pure function** ที่ดูแค่ เวลา + subtotal โควตาการใช้เป็น
  stateful เลยต้องอ่าน/เขียน `couponRepo` → เป็นตัวอย่างที่ดีของ check-then-act อีกจุด
- **จุดตัดกับ idempotency**: การ retry ด้วย `Idempotency-Key` เดิม **ต้องไม่** เพิ่ม count
  เพราะ `doCheckout` จะไม่ถูกเรียกซ้ำอยู่แล้ว (checkout คืน order เดิมก่อนถึง `doCheckout`)
  → เป็นบทเรียนว่า "นับ redemption ต้องอยู่ใน `doCheckout` เท่านั้น ไม่ใช่ใน `checkout`"

## 3. Data model changes (`src/types.ts`)

```ts
export interface Coupon {
  // …ของเดิม…
  maxRedemptions?: number | null;   // null/undefined = ไม่จำกัด (backward compatible)
  redeemedCount?: number;           // default 0
}
```

Seed ใน `app.ts` เพิ่มตัวอย่าง เช่น `SAVE10` ให้ `maxRedemptions: 2`

## 4. Files touched

| ไฟล์ | การเปลี่ยนแปลง |
|------|----------------|
| `src/types.ts` | เพิ่ม `maxRedemptions`, `redeemedCount` |
| `src/services/couponService.ts` | `discountForCoupon` เช็คโควตา (pure); เพิ่ม `redeemCoupon(code)` (stateful) |
| `src/services/orderService.ts` | ใน `doCheckout` หลัง persist สำเร็จ → `redeemCoupon` |
| `src/repositories/couponRepo.ts` | ใช้ `get`/`put` เดิม — ไม่ต้องแก้ |
| `src/app.ts` | seed คูปองที่มี `maxRedemptions` |
| `src/__tests__/couponService.test.ts` | test โควตาเต็ม → discount 0 |
| `src/__tests__/checkoutFeature.test.ts` | test นับ count + retry ไม่เพิ่ม count |

## 5. Two responsibilities, สองที่

### 5a. อ่าน (pure) — `discountForCoupon`
เพิ่มเงื่อนไข "โควตาเต็มแล้ว → 0" ต่อจากเช็คหมดอายุ ยังคง pure/testable ด้วย `fixedClock`:

```ts
const used = coupon.redeemedCount ?? 0;
const cap  = coupon.maxRedemptions ?? Infinity;
if (used >= cap) return 0;          // fail closed เหมือน expired
```

### 5b. เขียน (stateful) — `redeemCoupon(code)`
increment แบบ concurrency-safe ต่อ code:

```
redeemCoupon(code):
  withLock(`coupon:${code}`):                 ← กัน double-count เมื่อ checkout ขนานกัน
    coupon = couponRepo.get(code)
    if !coupon return
    couponRepo.put({ ...coupon, redeemedCount: (coupon.redeemedCount ?? 0) + 1 })
```

## 6. Flow: จุดเรียกใน `doCheckout`

```
doCheckout(input):
  coupon    = couponRepo.get(code)
  subtotal  = computeSubtotal(lines)
  discount  = discountForCoupon(coupon, subtotal)   ← อ่าน count ณ ตอนนั้น
  breakdown = priceFromSubtotal(subtotal, discount)
  …reserve stock (+ rollback)…
  orderRepo.put(order)
  if coupon && discount > 0:                          ← นับเฉพาะตอนใช้ได้จริง
      redeemCoupon(coupon.code)                        ← หลัง persist สำเร็จเท่านั้น
  return order
```

จุดที่ load-bearing:
- **นับใน `doCheckout` ไม่ใช่ `checkout`** → retry ด้วย idem key เดิมไม่แตะ count (คืน order เดิมก่อน)
- **นับหลัง `orderRepo.put` สำเร็จ** → checkout ที่ throw ระหว่างทางไม่กิน quota
- เงื่อนไข `discount > 0` → คูปองที่ไม่ผ่าน (subtotal ต่ำ/หมดอายุ/เต็มโควตา) ไม่ถูกนับ

> ⚠️ Race ที่ยอมรับได้ในสเกลนี้: 2 checkout อ่าน `redeemedCount` เท่ากันก่อนคนใดคนหนึ่ง redeem
> อาจทำให้ redeem เกิน cap ไป 1 ครั้งได้ ถ้าอยากกันเป๊ะต้องย้าย read+redeem เข้า `withLock('coupon:…')`
> เดียวกัน — ระบุไว้ใน design เป็น trade-off / extension สำหรับ QA track

## 7. Test plan

`couponService.test.ts` (pure):
1. `redeemedCount < maxRedemptions` → คิดส่วนลดปกติ
2. `redeemedCount >= maxRedemptions` → discount `0`
3. `maxRedemptions` เป็น null/undefined → ไม่จำกัด (คิดส่วนลดเสมอ)

`checkoutFeature.test.ts` (integration):
4. คูปอง cap 2: checkout 3 ครั้ง → ครั้งที่ 3 จ่ายราคาเต็ม, `redeemedCount === 2`
5. **idempotent retry**: checkout ด้วย idem key เดิม 2 รอบ → `redeemedCount` เพิ่มแค่ **1**
6. checkout ที่ stock ไม่พอ (throw) → `redeemedCount` ไม่ขยับ

## 8. Out of scope

- โควตาต่อผู้ใช้ (per-customer limit) — ตอนนี้ไม่มี concept ของ user
- คืน redemption เมื่อ order ถูก cancel (โยงกับ `order-cancellation.md` — เป็น follow-up)
- Distributed counter / persistence จริง (state อยู่ใน memory ตาม repo)
