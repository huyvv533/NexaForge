# Pricing Engine Specification (`PRICING_SPEC`)

## Baseline Specification (Contains Defect D1)

- All monetary amounts are represented in integer cents.
- Tax is applied to the subtotal before discounts (`tax = roundHalfUp(subtotal * taxRate)`).
- Tiered quantity discounts (`>= 5` units -> `5%`) and coupon codes (`PERCENT` or `FIXED`) reduce the cart amount.
