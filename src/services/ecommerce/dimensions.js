// Independent order dimensions.
//
// `commercialStatus` remains the single persisted lifecycle state machine
// (domain.STATES): it decides which transitions, stock movements and
// permissions apply, and every historical order keeps its value. The
// dimensions below describe one aspect of an order each and can be combined
// freely: an order can be completed, delivered, COD collected and awaiting
// agency remittance at the same time.
//
//   lifecycle     persisted  commercialStatus (NEW ... DELIVERED/RETURNED/CANCELLED)
//   commercial    derived    NEW, ON_HOLD, CONFIRMED, PROCESSING, COMPLETED, CANCELLED
//   confirmation  persisted* confirmation.status (+ claim => IN_PROGRESS)
//   fulfillment   derived    from lifecycle + fulfillment.stage
//   delivery      derived    from lifecycle + shipment.status
//   payment       derived    from financials + payment amounts + returns
//   return        persisted* returnState (summary of CommerceReturn records)
//   settlement    persisted* settlement.status (agency remittance)
//
// (*) Orders written before these fields existed are derived from the data
// they already have, both here and in the query clauses, so nothing depends
// on running the backfill script first.
const { round } = require("./domain");

const CLAIM_MINUTES = 15;
const ACTIVE = ["NEW", "CONFIRMED", "PREPARING", "READY_TO_SHIP", "SHIPPED", "OUT_FOR_DELIVERY", "FAILED_DELIVERY", "RETURNING"];
const SHIPPED_STATES = ["SHIPPED", "OUT_FOR_DELIVERY", "FAILED_DELIVERY", "DELIVERED", "RETURNING", "RETURNED"];
const PRE_SHIPMENT = ["NEW", "CONFIRMED", "PREPARING", "READY_TO_SHIP"];

const DIMENSIONS = {
  commercial: ["NEW", "ON_HOLD", "CONFIRMED", "PROCESSING", "COMPLETED", "CANCELLED"],
  confirmation: ["PENDING", "IN_PROGRESS", "NO_ANSWER", "CALLBACK", "CONFIRMED", "REJECTED", "INVALID_CONTACT", "CLOSED"],
  fulfillment: ["UNFULFILLED", "AWAITING_STOCK", "AWAITING_PRODUCTION", "IN_PRODUCTION", "PREPARING", "PACKED", "READY_TO_SHIP", "FULFILLED", "CANCELLED"],
  delivery: [
    "NOT_SHIPPED", "AWAITING_PICKUP", "PICKED_UP", "IN_TRANSIT", "AT_AGENCY", "AVAILABLE_FOR_PICKUP", "OUT_FOR_DELIVERY",
    "RESCHEDULED", "ATTEMPTED", "REFUSED", "FAILED", "DELIVERED", "RETURNING", "RETURNED", "LOST", "DAMAGED",
  ],
  payment: ["UNPAID", "COD_PENDING", "PARTIALLY_PAID", "PAID", "COD_COLLECTED", "REFUND_PENDING", "PARTIALLY_REFUNDED", "REFUNDED", "VOIDED"],
  return: ["NONE", "REQUESTED", "APPROVED", "REJECTED", "RETURNING", "RECEIVED", "INSPECTING", "COMPLETED", "PARTIAL"],
  settlement: ["NOT_APPLICABLE", "AWAITING", "PARTIAL", "SETTLED", "DISCREPANCY"],
};

// Detailed delivery states allowed inside each lifecycle stage, and the
// lifecycle stage a delivery update moves the order to.
const DELIVERY_SUBSTATES = {
  READY_TO_SHIP: ["AWAITING_PICKUP"],
  SHIPPED: ["PICKED_UP", "IN_TRANSIT", "AT_AGENCY", "AVAILABLE_FOR_PICKUP", "LOST", "DAMAGED"],
  OUT_FOR_DELIVERY: ["OUT_FOR_DELIVERY", "LOST", "DAMAGED"],
  FAILED_DELIVERY: ["ATTEMPTED", "RESCHEDULED", "REFUSED", "FAILED", "AVAILABLE_FOR_PICKUP", "LOST", "DAMAGED"],
  DELIVERED: ["DELIVERED"],
  RETURNING: ["RETURNING", "LOST", "DAMAGED"],
  RETURNED: ["RETURNED"],
};
const DELIVERY_LIFECYCLE = {
  AWAITING_PICKUP: "READY_TO_SHIP",
  PICKED_UP: "SHIPPED",
  IN_TRANSIT: "SHIPPED",
  AT_AGENCY: "SHIPPED",
  AVAILABLE_FOR_PICKUP: null, // SHIPPED or FAILED_DELIVERY: stays where it is
  OUT_FOR_DELIVERY: "OUT_FOR_DELIVERY",
  ATTEMPTED: "FAILED_DELIVERY",
  RESCHEDULED: "FAILED_DELIVERY",
  REFUSED: "FAILED_DELIVERY",
  FAILED: "FAILED_DELIVERY",
  DELIVERED: "DELIVERED",
  RETURNING: "RETURNING",
  RETURNED: "RETURNED",
  LOST: null,
  DAMAGED: null,
};

const lastAttempt = (order) => (order.confirmation?.attempts || []).at(-1);
const claimActive = (order, now = new Date()) =>
  Boolean(order.confirmation?.claimedBy && order.confirmation?.claimedAt && now - new Date(order.confirmation.claimedAt) < CLAIM_MINUTES * 60000);

function commercialOf(order) {
  const s = order.commercialStatus;
  if (s === "CANCELLED") return "CANCELLED";
  if (["DELIVERED", "RETURNED"].includes(s)) return "COMPLETED";
  if (order.hold?.active) return "ON_HOLD";
  if (s === "NEW") return "NEW";
  if (s === "CONFIRMED") return "CONFIRMED";
  return "PROCESSING";
}

/** Persistable confirmation outcome (no time-based claim). */
function storedConfirmationOf(order) {
  const s = order.commercialStatus;
  if (order.confirmation?.confirmedAt) return "CONFIRMED";
  const last = lastAttempt(order);
  if (s === "CANCELLED") return last?.outcome === "REFUSED" ? "REJECTED" : last?.outcome === "INVALID_PHONE" ? "INVALID_CONTACT" : "CLOSED";
  // Imported/legacy orders past confirmation without a confirmation date.
  if (s !== "NEW") return "CONFIRMED";
  switch (last?.outcome) {
    case "NO_ANSWER": return "NO_ANSWER";
    case "POSTPONED":
    case "FOLLOW_UP": return order.confirmation?.followUpAt ? "CALLBACK" : "NO_ANSWER";
    case "INVALID_PHONE": return "INVALID_CONTACT";
    case "REFUSED": return "REJECTED";
    default: return "PENDING";
  }
}
function confirmationOf(order, now = new Date()) {
  if (order.commercialStatus === "NEW" && claimActive(order, now)) return "IN_PROGRESS";
  return storedConfirmationOf(order);
}

function fulfillmentOf(order) {
  const s = order.commercialStatus;
  const stage = order.fulfillment?.stage;
  if (SHIPPED_STATES.includes(s)) return "FULFILLED";
  if (s === "CANCELLED") return "CANCELLED";
  if (s === "READY_TO_SHIP") return "READY_TO_SHIP";
  if (s === "NEW") return "UNFULFILLED";
  if (["AWAITING_STOCK", "AWAITING_PRODUCTION", "IN_PRODUCTION", "PACKED"].includes(stage)) return stage;
  if (s === "PREPARING") return "PREPARING";
  return "UNFULFILLED";
}

function deliveryOf(order) {
  const s = order.commercialStatus;
  const detail = order.shipment?.status;
  if (detail && (DELIVERY_SUBSTATES[s] || []).includes(detail)) return detail;
  switch (s) {
    case "READY_TO_SHIP": return order.shipment?.trackingNumber ? "AWAITING_PICKUP" : "NOT_SHIPPED";
    case "SHIPPED": return "IN_TRANSIT";
    case "OUT_FOR_DELIVERY": return "OUT_FOR_DELIVERY";
    case "FAILED_DELIVERY": return "FAILED";
    case "DELIVERED": return "DELIVERED";
    case "RETURNING": return "RETURNING";
    case "RETURNED": return "RETURNED";
    default: return "NOT_SHIPPED";
  }
}

const receivedOf = (order) => round((order.payment?.paid || 0) + (order.payment?.collected || 0) - (order.payment?.refunded || 0));
function paymentOf(order, { refundDue = order.payment?.refundDue || 0 } = {}) {
  const total = order.financials?.total || 0;
  const refunded = order.payment?.refunded || 0;
  const got = receivedOf(order);
  const closed = ["CANCELLED", "RETURNED"].includes(order.commercialStatus);
  if ((closed && got > 0) || refundDue > 0) return "REFUND_PENDING";
  if (refunded > 0) return got > 0 ? "PARTIALLY_REFUNDED" : "REFUNDED";
  if (closed) return "VOIDED";
  if (total > 0 && got >= total) return (order.payment?.collected || 0) > 0 && order.payment?.method === "COD" ? "COD_COLLECTED" : "PAID";
  if (got > 0) return "PARTIALLY_PAID";
  if (order.commercialStatus === "DELIVERED") return "COD_PENDING";
  return "UNPAID";
}

function returnOf(order) {
  if (order.returnState && order.returnState !== "NONE") return order.returnState;
  // Orders returned before return records existed.
  if (order.commercialStatus === "RETURNING") return "RETURNING";
  if (order.commercialStatus === "RETURNED") return order.inventoryState === "CONSUMED" ? "RECEIVED" : "COMPLETED";
  return "NONE";
}

function settlementOf(order) {
  if (order.settlement?.status) return order.settlement.status;
  // Tracked for COD orders whose delivery was recorded with a date (this
  // release onwards); older delivered orders can still be added by hand.
  if (order.commercialStatus === "DELIVERED" && (order.payment?.method || "COD") === "COD" && order.shipment?.deliveredAt) return "AWAITING";
  return "NOT_APPLICABLE";
}

function dimensionsOf(order, now = new Date(), extra = {}) {
  return {
    lifecycle: order.commercialStatus,
    commercial: commercialOf(order),
    confirmation: confirmationOf(order, now),
    fulfillment: fulfillmentOf(order),
    delivery: deliveryOf(order),
    payment: paymentOf(order, extra),
    return: returnOf(order),
    settlement: settlementOf(order),
  };
}

// ---------------------------------------------------------------- queries
const lastOutcome = { $arrayElemAt: [{ $ifNull: ["$confirmation.attempts.outcome", []] }, -1] };
const legacyAware = (field, value, legacy) => ({
  $or: [{ [field]: value }, { [field]: { $exists: false }, ...legacy }],
});
const received = {
  $subtract: [
    { $add: [{ $ifNull: ["$payment.paid", 0] }, { $ifNull: ["$payment.collected", 0] }] },
    { $ifNull: ["$payment.refunded", 0] },
  ],
};

function confirmationClause(value, now = new Date()) {
  const claimFrom = new Date(now - CLAIM_MINUTES * 60000);
  const outcomeIs = (...list) => ({ $expr: { $in: [lastOutcome, list] } });
  switch (value) {
    case "IN_PROGRESS":
      return { commercialStatus: "NEW", "confirmation.claimedBy": { $ne: null }, "confirmation.claimedAt": { $gte: claimFrom } };
    case "PENDING":
      return legacyAware("confirmation.status", "PENDING", { commercialStatus: "NEW", "confirmation.attempts.0": { $exists: false } });
    case "NO_ANSWER":
      return legacyAware("confirmation.status", "NO_ANSWER", { commercialStatus: "NEW", ...outcomeIs("NO_ANSWER") });
    case "CALLBACK":
      return legacyAware("confirmation.status", "CALLBACK", { commercialStatus: "NEW", "confirmation.followUpAt": { $ne: null } });
    case "INVALID_CONTACT":
      return legacyAware("confirmation.status", "INVALID_CONTACT", { commercialStatus: { $in: ["NEW", "CANCELLED"] }, ...outcomeIs("INVALID_PHONE") });
    case "REJECTED":
      return legacyAware("confirmation.status", "REJECTED", { commercialStatus: { $in: ["NEW", "CANCELLED"] }, ...outcomeIs("REFUSED") });
    case "CONFIRMED":
      return legacyAware("confirmation.status", "CONFIRMED", { commercialStatus: { $nin: ["NEW", "CANCELLED"] } });
    case "CLOSED":
      return legacyAware("confirmation.status", "CLOSED", { commercialStatus: "CANCELLED", ...{ $expr: { $not: [{ $in: [lastOutcome, ["REFUSED", "INVALID_PHONE"]] }] } } });
    default:
      return null;
  }
}

function fulfillmentClause(value) {
  switch (value) {
    case "FULFILLED": return { commercialStatus: { $in: SHIPPED_STATES } };
    case "CANCELLED": return { commercialStatus: "CANCELLED" };
    case "READY_TO_SHIP": return { commercialStatus: "READY_TO_SHIP" };
    case "AWAITING_STOCK":
    case "AWAITING_PRODUCTION":
    case "IN_PRODUCTION":
    case "PACKED":
      return { commercialStatus: { $in: ["CONFIRMED", "PREPARING"] }, "fulfillment.stage": value };
    case "PREPARING":
      return { commercialStatus: "PREPARING", "fulfillment.stage": { $nin: ["AWAITING_STOCK", "AWAITING_PRODUCTION", "IN_PRODUCTION", "PACKED"] } };
    case "UNFULFILLED":
      return { $or: [{ commercialStatus: "NEW" }, { commercialStatus: "CONFIRMED", "fulfillment.stage": { $nin: ["AWAITING_STOCK", "AWAITING_PRODUCTION", "IN_PRODUCTION", "PACKED"] } }] };
    default:
      return null;
  }
}

function deliveryClause(value) {
  const stages = Object.entries(DELIVERY_SUBSTATES).filter(([, list]) => list.includes(value)).map(([stage]) => stage);
  const explicit = stages.length ? { commercialStatus: { $in: stages }, "shipment.status": value } : null;
  const notDetailed = (stage) => ({ commercialStatus: stage, "shipment.status": { $nin: DELIVERY_SUBSTATES[stage] } });
  switch (value) {
    case "NOT_SHIPPED":
      return { $or: [{ commercialStatus: { $in: ["NEW", "CONFIRMED", "PREPARING", "CANCELLED"] } }, { commercialStatus: "READY_TO_SHIP", "shipment.trackingNumber": { $in: [null, ""] } }] };
    case "AWAITING_PICKUP":
      return { commercialStatus: "READY_TO_SHIP", "shipment.trackingNumber": { $nin: [null, ""] } };
    case "IN_TRANSIT": return { $or: [explicit, notDetailed("SHIPPED")] };
    case "OUT_FOR_DELIVERY": return { $or: [explicit, notDetailed("OUT_FOR_DELIVERY")] };
    case "FAILED": return { $or: [explicit, notDetailed("FAILED_DELIVERY")] };
    case "DELIVERED": return { commercialStatus: "DELIVERED" };
    case "RETURNING": return { $or: [explicit, notDetailed("RETURNING")] };
    case "RETURNED": return { commercialStatus: "RETURNED" };
    default: return explicit;
  }
}

const noRefundDue = { "payment.refundDue": { $in: [0, null] } };
const PAYMENT_BASE = {
  UNPAID: { commercialStatus: { $nin: ["CANCELLED", "RETURNED", "DELIVERED"] }, "payment.refunded": { $in: [0, null] }, $expr: { $lte: [received, 0] } },
  COD_PENDING: { commercialStatus: "DELIVERED", "payment.refunded": { $in: [0, null] }, $expr: { $lt: [received, "$financials.total"] } },
  PARTIALLY_PAID: { commercialStatus: { $nin: ["CANCELLED", "RETURNED"] }, "payment.refunded": { $in: [0, null] }, $expr: { $and: [{ $gt: [received, 0] }, { $lt: [received, "$financials.total"] }] } },
  PAID: { "payment.refunded": { $in: [0, null] }, commercialStatus: { $nin: ["CANCELLED", "RETURNED"] }, $expr: { $gte: [received, "$financials.total"] } },
  COD_COLLECTED: { "payment.method": "COD", "payment.collected": { $gt: 0 }, "payment.refunded": { $in: [0, null] }, commercialStatus: { $nin: ["CANCELLED", "RETURNED"] }, $expr: { $gte: [received, "$financials.total"] } },
  REFUND_PENDING: null,
  PARTIALLY_REFUNDED: { "payment.refunded": { $gt: 0 }, $expr: { $gt: [received, 0] } },
  REFUNDED: { "payment.refunded": { $gt: 0 }, $expr: { $lte: [received, 0] } },
  VOIDED: { commercialStatus: { $in: ["CANCELLED", "RETURNED"] }, "payment.refunded": { $in: [0, null] }, $expr: { $lte: [received, 0] } },
};

// REFUND_PENDING wins over every other payment state (as in paymentOf).
const PAYMENT_CLAUSES = Object.fromEntries(
  Object.entries(PAYMENT_BASE).map(([key, value]) => [
    key,
    key === "REFUND_PENDING"
      ? { $or: [{ commercialStatus: { $in: ["CANCELLED", "RETURNED"] }, $expr: { $gt: [received, 0] } }, { "payment.refundDue": { $gt: 0 } }] }
      : { $and: [value, noRefundDue, ...(["UNPAID", "COD_PENDING", "PARTIALLY_PAID", "PAID", "COD_COLLECTED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(key) ? [{ $nor: [{ commercialStatus: { $in: ["CANCELLED", "RETURNED"] }, $expr: { $gt: [received, 0] } }] }] : [])] },
  ]),
);

function returnClause(value) {
  switch (value) {
    case "NONE":
      return { returnState: { $in: ["NONE", null] }, commercialStatus: { $nin: ["RETURNING", "RETURNED"] } };
    case "RETURNING":
      return { $or: [{ returnState: "RETURNING" }, { returnState: { $in: ["NONE", null] }, commercialStatus: "RETURNING" }] };
    case "RECEIVED":
      return { $or: [{ returnState: "RECEIVED" }, { returnState: { $in: ["NONE", null] }, commercialStatus: "RETURNED", inventoryState: "CONSUMED" }] };
    case "COMPLETED":
      return { $or: [{ returnState: "COMPLETED" }, { returnState: { $in: ["NONE", null] }, commercialStatus: "RETURNED", inventoryState: { $ne: "CONSUMED" } }] };
    case "ANY":
      return { $or: [{ returnState: { $nin: ["NONE", null] } }, { commercialStatus: { $in: ["RETURNING", "RETURNED"] } }] };
    case "OPEN":
      return { $or: [{ returnState: { $in: ["REQUESTED", "APPROVED", "RETURNING", "RECEIVED", "INSPECTING"] } }, { returnState: { $in: ["NONE", null] }, commercialStatus: "RETURNING" }, { returnState: { $in: ["NONE", null] }, commercialStatus: "RETURNED", inventoryState: "CONSUMED" }] };
    default:
      return { returnState: value };
  }
}

function settlementClause(value) {
  if (value === "AWAITING")
    return { $or: [{ "settlement.status": "AWAITING" }, { "settlement.status": { $exists: false }, commercialStatus: "DELIVERED", "payment.method": { $in: ["COD", null] }, "shipment.deliveredAt": { $ne: null } }] };
  if (value === "NOT_APPLICABLE")
    return { "settlement.status": { $in: [null, "NOT_APPLICABLE"] }, $nor: [{ commercialStatus: "DELIVERED", "shipment.deliveredAt": { $ne: null } }] };
  return { "settlement.status": value };
}

function commercialClause(value) {
  switch (value) {
    case "NEW": return { commercialStatus: "NEW", "hold.active": { $ne: true } };
    case "ON_HOLD": return { "hold.active": true, commercialStatus: { $in: ACTIVE } };
    case "CONFIRMED": return { commercialStatus: "CONFIRMED", "hold.active": { $ne: true } };
    case "PROCESSING": return { commercialStatus: { $in: ACTIVE.filter((s) => !["NEW", "CONFIRMED"].includes(s)) }, "hold.active": { $ne: true } };
    case "COMPLETED": return { commercialStatus: { $in: ["DELIVERED", "RETURNED"] } };
    case "CANCELLED": return { commercialStatus: "CANCELLED" };
    default: return null;
  }
}

/** Mongo clause for `dimension = value` (null when the value is unknown). */
function clause(dimension, value, now = new Date()) {
  switch (dimension) {
    case "commercial": return commercialClause(value);
    case "confirmation": return confirmationClause(value, now);
    case "fulfillment": return fulfillmentClause(value);
    case "delivery": return deliveryClause(value);
    case "payment": return PAYMENT_CLAUSES[value] || null;
    case "return": return [...DIMENSIONS.return, "ANY", "OPEN"].includes(value) ? returnClause(value) : null;
    case "settlement": return DIMENSIONS.settlement.includes(value) ? settlementClause(value) : null;
    default: return null;
  }
}

module.exports = {
  CLAIM_MINUTES,
  ACTIVE,
  PRE_SHIPMENT,
  SHIPPED_STATES,
  DIMENSIONS,
  DELIVERY_SUBSTATES,
  DELIVERY_LIFECYCLE,
  claimActive,
  commercialOf,
  storedConfirmationOf,
  confirmationOf,
  fulfillmentOf,
  deliveryOf,
  paymentOf,
  returnOf,
  settlementOf,
  receivedOf,
  dimensionsOf,
  clause,
};
