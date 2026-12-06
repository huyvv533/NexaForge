# Cart Pricing Rules

## Calculation Order (DEFECTIVE BASELINE D1)

Tax is applied to the subtotal before discounts.

1. Sum line-item subtotals in integer cents (`unitPriceCents * quantity`).
2. Compute tax against the pre-discount subtotal.
3. Subtract any percentage or fixed-amount coupon discount.
