# Operations V2 — order architecture, workflows and migration

This release turns the administration into one operations platform: one
order lifecycle, independent operational dimensions, and workspaces for
confirmation, shipping, returns, COD settlement, inventory, discounts, drafts,
abandoned checkouts, marketing and an Action Center.

## 1. Order status architecture

`commercialStatus` stays the **single persisted lifecycle** (state machine in
`services/ecommerce/domain.js`). Every historical order keeps its value and
every existing transition, permission and stock effect is unchanged. One
transition was added: `FAILED_DELIVERY → DELIVERED` (a rescheduled visit or a
stop-desk pickup after a failed attempt).

The other aspects of an order are **independent dimensions**
(`services/ecommerce/dimensions.js`), exposed on every order as
`order.dimensions` and filterable in the list:

| Dimension | Stored as | Values |
|---|---|---|
| Lifecycle | `commercialStatus` (persisted) | NEW, CONFIRMED, PREPARING, READY_TO_SHIP, SHIPPED, OUT_FOR_DELIVERY, FAILED_DELIVERY, DELIVERED, RETURNING, RETURNED, CANCELLED |
| Commercial | derived | NEW, ON_HOLD, CONFIRMED, PROCESSING, COMPLETED, CANCELLED |
| Confirmation | `confirmation.status` (persisted, legacy-derived) + claim | PENDING, IN_PROGRESS, NO_ANSWER, CALLBACK, CONFIRMED, REJECTED, INVALID_CONTACT, CLOSED |
| Fulfillment | derived from lifecycle + `fulfillment.stage` | UNFULFILLED, AWAITING_STOCK, AWAITING_PRODUCTION, IN_PRODUCTION, PREPARING, PACKED, READY_TO_SHIP, FULFILLED, CANCELLED |
| Delivery | derived from lifecycle + `shipment.status` | NOT_SHIPPED, AWAITING_PICKUP, PICKED_UP, IN_TRANSIT, AT_AGENCY, AVAILABLE_FOR_PICKUP, OUT_FOR_DELIVERY, RESCHEDULED, ATTEMPTED, REFUSED, FAILED, DELIVERED, RETURNING, RETURNED, LOST, DAMAGED |
| Payment | derived from amounts + `payment.refundDue` | UNPAID, COD_PENDING, PARTIALLY_PAID, PAID, COD_COLLECTED, REFUND_PENDING, PARTIALLY_REFUNDED, REFUNDED, VOIDED |
| Return | `returnState` (summary of return records; legacy-derived) | NONE, REQUESTED, APPROVED, REJECTED, RETURNING, RECEIVED, INSPECTING, COMPLETED, PARTIAL |
| Settlement | `settlement.status` | NOT_APPLICABLE, AWAITING, PARTIAL, SETTLED, DISCREPANCY |

An order can be COMPLETED + DELIVERED + COD_COLLECTED + AWAITING remittance at
the same time.

### Where each requested status lives

| Requested status | Representation |
|---|---|
| Draft | `CommerceDraftOrder` (separate record, no stock, no sale) |
| New / Awaiting confirmation | lifecycle NEW, confirmation PENDING |
| Confirmation in progress | confirmation IN_PROGRESS (agent claim, 15 min) |
| No answer / Callback scheduled / Invalid phone | confirmation NO_ANSWER / CALLBACK / INVALID_CONTACT |
| Confirmed | lifecycle CONFIRMED |
| On hold | `hold` flag (blocks confirmation and progress) |
| Rejected by customer | confirmation REJECTED (+ CANCELLED with reason) |
| Processing / Preparing | lifecycle PREPARING |
| Awaiting stock / production, In production, Packing | fulfillment stage |
| Ready to ship | lifecycle READY_TO_SHIP |
| Awaiting pickup … Out for delivery, Rescheduled, Attempted, Failed | delivery dimension (`shipment.status`) |
| Delivered | lifecycle DELIVERED |
| Refused by customer (at door) | delivery REFUSED |
| Return requested … Exchanged | `CommerceReturn` records (type RETURN / EXCHANGE / DELIVERY_RETURN) |
| Cancellation requested, Delivery dispute | issue types (CANCELLATION_REQUESTED, DELIVERY_DISPUTE) |
| Lost / Damaged shipment | delivery LOST / DAMAGED + critical blocking issue |
| Cancelled | lifecycle CANCELLED |

### Actions (all through `POST /ecommerce/orders/:id/actions`)

Existing: `transition`, `confirmation`, `note`, `assign`, `important`, `issue`,
`resolve`, `shipment`, `payment`, `restock`, `productionStart`,
`productionFinish`, `edit`. New:

- `delivery` — one detailed delivery update; moves the lifecycle when the state
  implies it (e.g. READY_TO_SHIP + "out for delivery" → SHIPPED → OUT_FOR_DELIVERY),
  records history, optional `collected` (cash taken by the courier) and
  `shippingCost`. LOST/DAMAGED open a critical issue.
- `fulfillmentStage` — AWAITING_STOCK, AWAITING_PRODUCTION, PACKED, back to normal.
- `hold` / `release`.

Every action keeps the revision check, request-id idempotency, per-action
permission and an event in the order timeline. Bulk actions accept
`transition`, `assign`, `delivery`, `fulfillmentStage`, `hold`, `release`.

## 2. Stock and money effects

- Confirm reserves, cancel releases, ship consumes (unchanged).
- A returned shipment creates a DELIVERY_RETURN record; **nothing is restocked
  before inspection**. Inspection decides per line: RESTOCK (sellable),
  QUARANTINE, DAMAGED (non-sellable buckets on `CommerceInventoryItem`) or
  DISCARD. The order's one-step "restock" still works and completes the
  inspection as "restock all". If the store setting *inspection required* is
  turned off, received returns are restocked on reception.
- Partial returns keep the order DELIVERED; refunds reduce realised revenue.
  Full returns move the order to RETURNING/RETURNED.
- Exchanges create a linked replacement order (`source: "exchange"`,
  `exchangeOf`) with its own lifecycle, stock and payments.
- Manual stock adjustments refuse negative stock and record actor, reason code
  and note (`StockMovement.code`, `bucket`, `units`).
- COD settlements record, per order, cash collected, agency fees and amount
  received; partial and mismatched amounts stay visible (PARTIAL /
  DISCREPANCY). Remitted cash is recorded as collected on the order.

## 3. Discounts

Product offers apply per line first (unchanged). Then at most one order
discount (the valid code entered, otherwise the best automatic one) and at
most one delivery discount. The same `pricing.calculate` serves staff orders,
drafts and the public checkout; usage is counted atomically at order creation;
conflicting automatic offers and duplicate codes are refused. Cost prices are
snapshotted on order lines (`unitCost`) and never sent to the public.

## 4. Permissions

New configurable permissions (no hardcoded roles): `ecommerce.returns`,
`ecommerce.finance`, `ecommerce.discounts`, `ecommerce.marketing`. Role
templates in the administrator editor (store manager, confirmation agent,
fulfillment, logistics, finance, product, marketing, support) only pre-fill
checkboxes. Every endpoint checks permissions on the server.

## 5. Migration (optional, safe, repeatable)

No migration is required: every dimension has a legacy fallback, both when
presenting an order and in list filters. To store derived values (faster
filters) and to grant the new permissions to administrators who already do
the matching work:

```
npm run migrate:operations-v2                 # dry run, reports only
npm run migrate:operations-v2 -- --apply      # orders: confirmation.status, lastAttemptAt, returnState
npm run migrate:operations-v2 -- --apply --permissions
```

It only sets fields that are missing (guarded per field), never overwrites,
and can be run any number of times. Permission grants: ship → returns;
payment + reports → finance; products.manage → discounts; reports or
analytics.marketing.view → marketing. Super administrators are skipped.

Settlement tracking starts with deliveries recorded after this release
(`shipment.deliveredAt`); older delivered orders can be included from the
"Record a remittance" screen.

## 6. New endpoints (authenticated unless noted)

`/action-center`, `/confirmation/next`, `/confirmation/stats`,
`/orders/:id/claim`, `/orders/:id/returns`, `/returns`, `/returns/:id`,
`/returns/:id/actions`, `/returns/:id/replacement`, `/shipping/bulk`,
`/manifests`, `/settlements`, `/settlements/pending`, `/inventory`,
`/inventory/movements`, `/inventory/adjust`, `/inventory/items`,
`/discounts`, `/drafts` (+ `/convert`), `/abandoned-checkouts` (+ `/draft`),
`/saved-views`, `/customer-segments`, `/marketing/spend`,
`/settings/operations`, and public `POST /checkout/session` (abandoned
checkout capture: valid phone required, 30-day TTL, setting-controlled).

## 7. Tests

`test/operations-v2.test.js` covers dimensions, delivery paths, holds,
fulfilment stages, the confirmation queue (priority and claims), partial and
full returns, inspection decisions, exchanges, settlements, inventory
adjustments, discounts, drafts, abandoned checkouts, filters with legacy
fallback, the backfill plan, the Action Center and settings automation.
