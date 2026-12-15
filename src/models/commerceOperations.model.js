// Operational records that sit next to orders: returns and exchanges, agency
// settlements, delivery manifests, store discounts, draft orders, abandoned
// checkout sessions, saved order views, advertising spend and per-variant
// inventory details. Each one references orders/products; none of them
// replaces the order, product or customer records.
const { Schema, model } = require("mongoose");
const ref = (name) => ({ type: Schema.Types.ObjectId, ref: name });
const history = { type: [Object], default: [] };

// ---------------------------------------------------------------- Returns
// One record per return or exchange. An order may have several (partial
// returns). Stock is never restored before the inspection decides it.
const returnLine = new Schema(
  {
    productId: ref("ProductSchema"),
    variantId: String,
    name: String,
    sku: String,
    options: Object,
    unitPrice: Number,
    quantity: Number,
    // Inspection result per line.
    condition: { type: String, enum: ["UNKNOWN", "NEW", "GOOD", "OPENED", "DAMAGED", "DEFECTIVE", "WRONG_ITEM", "MISSING"], default: "UNKNOWN" },
    decision: { type: String, enum: ["PENDING", "RESTOCK", "QUARANTINE", "DAMAGED", "DISCARD"], default: "PENDING" },
    decidedQuantity: Number,
    trackStock: Boolean,
  },
  { _id: false },
);
exports.Return = model(
  "CommerceReturn",
  new Schema(
    {
      number: { type: String, unique: true, required: true, immutable: true },
      orderId: { ...ref("EcommerceOrder"), required: true, index: true },
      orderNumber: String,
      customerId: ref("Customer"),
      customer: { name: String, phone: String },
      // RETURN: goods come back (refund optional). EXCHANGE: goods come back
      // and a linked replacement order is sent. DELIVERY_RETURN: the shipment
      // came back undelivered (refused, failed, unreachable).
      type: { type: String, enum: ["RETURN", "EXCHANGE", "DELIVERY_RETURN"], required: true },
      reason: {
        type: String,
        enum: ["CHANGED_MIND", "DAMAGED", "DEFECTIVE", "WRONG_ITEM", "NOT_AS_DESCRIBED", "SIZE_OR_FIT", "REFUSED_DELIVERY", "FAILED_DELIVERY", "LATE_DELIVERY", "OTHER"],
        required: true,
      },
      reasonNote: String,
      status: {
        type: String,
        enum: ["REQUESTED", "APPROVED", "REJECTED", "RETURNING", "RECEIVED", "INSPECTING", "COMPLETED", "CANCELLED"],
        default: "REQUESTED",
        index: true,
      },
      full: Boolean,
      lines: { type: [returnLine], default: [] },
      shipping: {
        agency: String,
        trackingNumber: String,
        // Cost paid by the store for bringing the goods back.
        cost: { type: Number, default: 0 },
        paidBy: { type: String, enum: ["STORE", "CUSTOMER", "AGENCY"], default: "STORE" },
      },
      refund: {
        requested: { type: Number, default: 0 },
        approved: { type: Number, default: 0 },
        refunded: { type: Number, default: 0 },
      },
      inspection: {
        result: { type: String, enum: ["PENDING", "ACCEPTED", "PARTIAL", "REJECTED"], default: "PENDING" },
        note: String,
        by: ref("User"),
        at: Date,
      },
      attachments: { type: [{ url: String, name: String, _id: false }], default: [] },
      exchangeOrderId: ref("EcommerceOrder"),
      responsible: ref("User"),
      createdBy: ref("User"),
      revision: { type: Number, default: 0 },
      history,
    },
    { timestamps: true, optimisticConcurrency: true },
  ).index({ status: 1, createdAt: -1 }),
);

// ------------------------------------------------------------ Settlements
// Money received from a delivery agency for cash it collected on delivery,
// reconciled order by order. A difference is kept as a discrepancy.
const settlementLine = new Schema(
  {
    orderId: ref("EcommerceOrder"),
    orderNumber: String,
    // Cash the agency collected for this order (COD amount).
    collected: Number,
    // Agency fees withheld for this order (delivery/return charges).
    fees: Number,
    // collected - fees: what the store should receive.
    expected: Number,
    received: Number,
    status: { type: String, enum: ["SETTLED", "PARTIAL", "DISCREPANCY"] },
    note: String,
  },
  { _id: false },
);
exports.Settlement = model(
  "CommerceSettlement",
  new Schema(
    {
      number: { type: String, unique: true, required: true, immutable: true },
      agency: { type: String, required: true, index: true },
      reference: String,
      receivedAt: { type: Date, required: true },
      method: { type: String, enum: ["BANK_TRANSFER", "CASH", "CHEQUE", "OTHER"], default: "BANK_TRANSFER" },
      // Amount actually received for the whole remittance.
      amount: { type: Number, required: true },
      lines: { type: [settlementLine], default: [] },
      totals: { collected: Number, fees: Number, expected: Number, received: Number, difference: Number },
      status: { type: String, enum: ["BALANCED", "DISCREPANCY"], default: "BALANCED" },
      note: String,
      createdBy: ref("User"),
      history,
    },
    { timestamps: true },
  ).index({ receivedAt: -1 }),
);

// -------------------------------------------------------------- Manifests
// A list of shipments handed to an agency together (printable/exportable).
exports.Manifest = model(
  "CommerceManifest",
  new Schema(
    {
      number: { type: String, unique: true, required: true, immutable: true },
      agency: { type: String, required: true },
      orderIds: [ref("EcommerceOrder")],
      note: String,
      createdBy: ref("User"),
    },
    { timestamps: true },
  ).index({ createdAt: -1 }),
);

// -------------------------------------------------------------- Discounts
// Store-level offers on top of product offers. At most one order discount
// and one shipping discount apply to an order (see discounts.service).
exports.Discount = model(
  "CommerceDiscount",
  new Schema(
    {
      title: { type: String, required: true },
      // Empty code = automatic discount; otherwise customers enter the code.
      code: { type: String, uppercase: true, trim: true },
      method: { type: String, enum: ["AUTOMATIC", "CODE"], required: true },
      type: { type: String, enum: ["PERCENTAGE", "FIXED", "FREE_SHIPPING", "SHIPPING_FIXED"], required: true },
      value: { type: Number, default: 0 },
      appliesTo: { type: String, enum: ["ALL", "PRODUCTS", "FAMILIES"], default: "ALL" },
      productIds: { type: [ref("ProductSchema")], default: [] },
      familyIds: { type: [ref("Family")], default: [] },
      minQuantity: { type: Number, default: 0 },
      minSubtotal: { type: Number, default: 0 },
      startsAt: Date,
      endsAt: Date,
      usageLimit: Number,
      usageCount: { type: Number, default: 0 },
      // Channels the offer is valid on.
      channels: { type: [String], default: ["online", "admin"] },
      active: { type: Boolean, default: true },
      revision: { type: Number, default: 0 },
      createdBy: ref("User"),
      history,
    },
    { timestamps: true },
  ).index({ code: 1 }, { unique: true, partialFilterExpression: { code: { $type: "string" } } }),
);

// ----------------------------------------------------------- Draft orders
// Prepared by staff, never reserves stock and never counts as a sale until it
// is converted into a real order.
exports.DraftOrder = model(
  "CommerceDraftOrder",
  new Schema(
    {
      number: { type: String, unique: true, required: true, immutable: true },
      status: { type: String, enum: ["OPEN", "CONVERTED", "DELETED"], default: "OPEN", index: true },
      customerId: ref("Customer"),
      customer: { name: String, phone: String, email: String },
      items: { type: [Object], default: [] },
      delivery: Object,
      discountCode: String,
      requiresProduction: Boolean,
      note: String,
      estimate: Object,
      convertedOrderId: ref("EcommerceOrder"),
      convertedAt: Date,
      createdBy: ref("User"),
      updatedBy: ref("User"),
      revision: { type: Number, default: 0 },
    },
    { timestamps: true },
  ).index({ updatedAt: -1 }),
);

// ------------------------------------------------------ Checkout sessions
// A public checkout where the visitor typed a valid phone number but did not
// submit. Anonymous visitors are never stored; records expire after 30 days.
exports.CheckoutSession = model(
  "CommerceCheckoutSession",
  new Schema(
    {
      token: { type: String, unique: true, required: true },
      phone: { type: String, required: true, index: true },
      name: String,
      items: { type: [Object], default: [] },
      delivery: Object,
      estimate: Number,
      landingPage: String,
      attribution: Object,
      status: { type: String, enum: ["OPEN", "CONTACTED", "RECOVERED", "DISMISSED"], default: "OPEN", index: true },
      recoveredOrderId: ref("EcommerceOrder"),
      contactedBy: ref("User"),
      contactedAt: Date,
      note: String,
      lastActivityAt: { type: Date, default: Date.now },
      expiresAt: { type: Date, default: () => new Date(Date.now() + 30 * 86400000) },
    },
    { timestamps: true },
  )
    .index({ expiresAt: 1 }, { expireAfterSeconds: 0 })
    .index({ lastActivityAt: -1 }),
);

// ------------------------------------------------------------ Saved views
exports.SavedView = model(
  "CommerceSavedView",
  new Schema(
    {
      owner: { ...ref("User"), required: true, index: true },
      scope: { type: String, enum: ["orders", "customers", "products"], default: "orders" },
      name: { type: String, required: true },
      query: { type: String, default: "" },
      shared: { type: Boolean, default: false },
      position: { type: Number, default: 0 },
    },
    { timestamps: true },
  ),
);

// --------------------------------------------------------- Marketing spend
// Advertising cost entered by staff, per campaign/source and period. Used to
// compute cost per confirmed/delivered order and return on ad spend.
exports.MarketingSpend = model(
  "CommerceMarketingSpend",
  new Schema(
    {
      source: String,
      campaign: String,
      channel: String,
      from: { type: Date, required: true },
      to: { type: Date, required: true },
      amount: { type: Number, required: true, min: 0 },
      note: String,
      createdBy: ref("User"),
    },
    { timestamps: true },
  ).index({ from: 1, to: 1 }),
);

// --------------------------------------------------------- Inventory items
// Per-variant operational stock details kept apart from the product document
// so product edits never overwrite them. Sellable stock stays on the variant
// (commerce.variants.quantity); these buckets are never sellable.
exports.InventoryItem = model(
  "CommerceInventoryItem",
  new Schema(
    {
      productId: { ...ref("ProductSchema"), required: true },
      variantId: { type: String, required: true },
      costPrice: Number,
      compareAtPrice: Number,
      lowStockThreshold: Number,
      incoming: { type: Number, default: 0, min: 0 },
      quarantined: { type: Number, default: 0, min: 0 },
      damaged: { type: Number, default: 0, min: 0 },
      location: String,
      updatedBy: ref("User"),
    },
    { timestamps: true },
  ).index({ productId: 1, variantId: 1 }, { unique: true }),
);
