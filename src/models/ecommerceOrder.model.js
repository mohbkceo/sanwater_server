const { Schema, model } = require("mongoose");
const { STATES } = require("../services/ecommerce/domain");
const ref = (name) => ({ type: Schema.Types.ObjectId, ref: name });
const event = new Schema(
  {
    kind: String,
    actor: ref("User"),
    at: { type: Date, default: Date.now },
    revision: Number,
    data: Object,
  },
  { _id: false },
);
const issue = new Schema({
  type: String,
  severity: { type: String, enum: ["INFO", "WARNING", "CRITICAL"] },
  blocking: Boolean,
  description: String,
  reporter: ref("User"),
  responsibleTeam: String,
  createdAt: Date,
  status: { type: String, enum: ["OPEN", "RESOLVED"], default: "OPEN" },
  resolvedBy: ref("User"),
  resolvedAt: Date,
});
const item = new Schema(
  {
    productId: ref("ProductSchema"),
    variantId: String,
    name: String,
    sku: String,
    options: Object,
    image: String,
    unitPrice: Number,
    quantity: Number,
    discount: Number,
    lineTotal: Number,
    trackStock: Boolean,
    requiresProduction: Boolean,
    overrideReason: String,
    // Cost snapshot at order time (from the inventory item), used for profit
    // only when every delivered line has one.
    unitCost: Number,
  },
  { _id: false },
);
// Acquisition snapshot taken from the visitor's signed analytics session when
// a public order is created. It outlives the session and is never edited.
// Campaigns are not stored anywhere else: links carry UTM values only.
const attribution = new Schema(
  {
    source: String,
    medium: String,
    campaign: String,
    content: String,
    term: String,
    utmId: String,
    channel: String,
    referrer: String,
    landingPage: String,
    model: { type: String, enum: ["session", "last_non_direct"] },
    sessionId: String,
    visitorId: String,
  },
  { _id: false },
);
const schema = new Schema(
  {
    orderNumber: {
      type: String,
      required: true,
      unique: true,
      immutable: true,
    },
    idempotencyKey: {
      type: String,
      required: true,
      unique: true,
      immutable: true,
    },
    requestHash: { type: String, immutable: true },
    customerId: ref("Customer"),
    customer: { name: String, phone: String, email: String },
    source: {
      type: String,
      enum: [
        "landing",
        "storefront",
        "manual",
        "import",
        "lead",
        "quotation",
        "migration",
        "exchange",
      ],
      required: true,
    },
    campaign: String,
    attribution: { type: attribution, default: undefined, immutable: true },
    externalReference: String,
    sourceRecord: { type: String, unique: true, sparse: true, immutable: true },
    items: [item],
    delivery: Object,
    financials: {
      subtotal: Number,
      discount: Number,
      shippingFee: Number,
      total: Number,
      currency: String,
      // Store-level discounts (see discounts.service): one order discount and
      // one shipping discount at most. `discount` above already includes the
      // order discount; `shippingFee` is the fee after the shipping discount.
      orderDiscount: Number,
      shippingDiscount: Number,
      shippingFeeBeforeDiscount: Number,
      discounts: { type: [Object], default: undefined },
    },
    payment: {
      method: { type: String, default: "COD" },
      paid: { type: Number, default: 0 },
      collected: { type: Number, default: 0 },
      refunded: { type: Number, default: 0 },
      // Refund approved on a return and not yet paid back.
      refundDue: { type: Number, default: 0 },
    },
    commercialStatus: {
      type: String,
      enum: Object.keys(STATES),
      default: "NEW",
      index: true,
    },
    // Independent operational dimensions. `commercialStatus` stays the
    // authoritative lifecycle; see services/ecommerce/dimensions.js.
    confirmation: {
      attempts: { type: [Object], default: [] },
      followUpAt: Date,
      confirmedAt: Date,
      // Persisted outcome of the confirmation work (PENDING, NO_ANSWER,
      // CALLBACK, CONFIRMED, REJECTED, INVALID_CONTACT, CLOSED). Older orders
      // without it are derived from their attempts.
      status: String,
      lastAttemptAt: Date,
      // A confirmation agent working on the order (expires on its own).
      claimedBy: ref("User"),
      claimedAt: Date,
    },
    fulfillment: {
      stage: { type: String, default: "PENDING" },
      requiresProduction: Boolean,
      stageAt: Date,
      producedAt: Date,
    },
    shipment: {
      provider: { type: String, default: "manual" },
      agency: String,
      trackingNumber: String,
      externalState: String,
      // Detailed delivery state inside the lifecycle stage (picked up, at the
      // agency, attempted, lost...) with its own history.
      status: String,
      cost: Number,
      registeredAt: Date,
      shippedAt: Date,
      deliveredAt: Date,
      rescheduledFor: Date,
      attempts: Number,
      manifestId: ref("CommerceManifest"),
      history: { type: [Object], default: undefined },
    },
    hold: {
      active: { type: Boolean, default: false },
      reason: String,
      until: Date,
      by: ref("User"),
      at: Date,
    },
    // Summary of the order's returns (see CommerceReturn). NONE when the
    // order never had one.
    returnState: { type: String, default: "NONE" },
    returnIds: { type: [{ type: Schema.Types.ObjectId, ref: "CommerceReturn" }], default: undefined },
    // Agency remittance for cash collected on delivery.
    settlement: {
      status: String,
      expected: Number,
      received: Number,
      fees: Number,
      settlementIds: { type: [{ type: Schema.Types.ObjectId, ref: "CommerceSettlement" }], default: undefined },
      settledAt: Date,
    },
    exchangeOf: ref("EcommerceOrder"),
    exchangeOrderIds: { type: [{ type: Schema.Types.ObjectId, ref: "EcommerceOrder" }], default: undefined },
    draftId: ref("CommerceDraftOrder"),
    inventoryState: {
      type: String,
      // INSPECTED: a return inspection decided every returned unit (some may
      // have been quarantined or written off instead of restocked).
      enum: ["NONE", "RESERVED", "CONSUMED", "RELEASED", "RESTOCKED", "INSPECTED"],
      default: "NONE",
    },
    assignment: ref("User"),
    important: { type: Boolean, default: false },
    internalNotes: { type: [Object], default: [] },
    issues: { type: [issue], default: [] },
    events: { type: [event], default: [] },
    operations: { type: [String], default: [] },
    revision: { type: Number, default: 0 },
    originalData: { type: Object, immutable: true },
    legacyCreatedAt: { type: Date, immutable: true },
    createdBy: ref("User"),
  },
  { timestamps: true, optimisticConcurrency: true },
);
schema.index({ createdAt: -1, _id: -1 });
schema.index({ commercialStatus: 1, createdAt: -1 });
schema.index({ source: 1, createdAt: -1 });
schema.index({ 'fulfillment.stage': 1, createdAt: -1 });
schema.index({ 'issues.status': 1, createdAt: -1 });
schema.index(
  { source: 1, externalReference: 1 },
  {
    unique: true,
    partialFilterExpression: { externalReference: { $type: "string" } },
  },
);
schema.index({ assignment: 1, commercialStatus: 1, createdAt: -1 });
schema.index({ customerId: 1, createdAt: -1 });
schema.index({ "customer.phone": 1 });
schema.index({ "confirmation.status": 1, createdAt: -1 });
schema.index({ "confirmation.followUpAt": 1 }, { partialFilterExpression: { commercialStatus: "NEW" } });
schema.index({ returnState: 1, createdAt: -1 });
schema.index({ "settlement.status": 1, "shipment.deliveredAt": -1 });
schema.index({ "shipment.agency": 1, commercialStatus: 1 });
module.exports = model("EcommerceOrder", schema);
