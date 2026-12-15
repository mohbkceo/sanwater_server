// Store-level discounts, applied identically to staff orders, drafts and the
// public checkout (pricing.calculate is the only caller).
//
// Rules that keep prices predictable:
//  1. Product offers (commerce.offer) apply per line first, as before.
//  2. Then at most ONE order discount (percentage or fixed) applies: the code
//     the customer entered when it is valid, otherwise the best automatic one.
//  3. Independently, at most ONE shipping discount applies, chosen the same way.
//  4. A discount never takes the merchandise or the shipping fee below zero.
const { Discount } = require("../../models/commerceOperations.model");
const { assert, round } = require("./domain");

const ORDER_TYPES = ["PERCENTAGE", "FIXED"];
const SHIPPING_TYPES = ["FREE_SHIPPING", "SHIPPING_FIXED"];

function activeAt(discount, now) {
  return (
    discount.active &&
    (!discount.startsAt || now >= new Date(discount.startsAt)) &&
    (!discount.endsAt || now <= new Date(discount.endsAt)) &&
    (discount.usageLimit == null || discount.usageCount < discount.usageLimit)
  );
}

/** Lines the discount covers, given product families resolved by productId. */
function eligibleLines(discount, items, families) {
  if (discount.appliesTo === "PRODUCTS") {
    const ids = new Set((discount.productIds || []).map(String));
    return items.filter((i) => ids.has(String(i.productId)));
  }
  if (discount.appliesTo === "FAMILIES") {
    const ids = new Set((discount.familyIds || []).map(String));
    return items.filter((i) => ids.has(String(families.get(String(i.productId)) || "")));
  }
  return items;
}

/** Amount a discount takes off this cart (0 when not eligible). */
function amountFor(discount, items, shippingFee, families) {
  const lines = eligibleLines(discount, items, families);
  if (!lines.length) return 0;
  const quantity = lines.reduce((s, i) => s + i.quantity, 0);
  const base = round(lines.reduce((s, i) => s + i.lineTotal, 0));
  if (quantity < (discount.minQuantity || 0) || base < (discount.minSubtotal || 0)) return 0;
  switch (discount.type) {
    case "PERCENTAGE": return Math.min(base, round((base * discount.value) / 100));
    case "FIXED": return Math.min(base, round(discount.value));
    case "FREE_SHIPPING": return round(shippingFee);
    case "SHIPPING_FIXED": return Math.min(round(shippingFee), round(discount.value));
    default: return 0;
  }
}

const summary = (d, amount) => ({ id: d._id, title: d.title, code: d.code || null, type: d.type, amount });

/**
 * Chooses the discounts for a priced cart.
 * @returns {{ orderDiscount, shippingDiscount, applied: object[], codeError?: string }}
 */
async function evaluate({ items, shippingFee, code, channel, families, session = null, now = new Date() }) {
  const wanted = code ? String(code).trim().toUpperCase() : "";
  const candidates = await Discount.find({
    active: true,
    channels: channel,
    $or: [{ method: "AUTOMATIC" }, ...(wanted ? [{ method: "CODE", code: wanted }] : [])],
  })
    .session(session)
    .lean();
  const live = candidates.filter((d) => activeAt(d, now));
  let codeError;
  const coded = wanted ? live.find((d) => d.code === wanted) : null;
  if (wanted && !coded) codeError = "DISCOUNT_CODE_INVALID";
  const pick = (types) => {
    const scored = live
      .filter((d) => types.includes(d.type))
      .map((d) => ({ d, amount: amountFor(d, items, shippingFee, families) }))
      .filter((x) => x.amount > 0);
    const codeMatch = coded && types.includes(coded.type) ? scored.find((x) => String(x.d._id) === String(coded._id)) : null;
    if (coded && types.includes(coded.type) && !codeMatch) codeError = "DISCOUNT_CODE_NOT_ELIGIBLE";
    if (codeMatch) return codeMatch;
    return scored.filter((x) => x.d.method === "AUTOMATIC").sort((a, b) => b.amount - a.amount)[0] || null;
  };
  const order = pick(ORDER_TYPES);
  const ship = pick(SHIPPING_TYPES);
  return {
    orderDiscount: order?.amount || 0,
    shippingDiscount: ship?.amount || 0,
    applied: [order && summary(order.d, order.amount), ship && summary(ship.d, ship.amount)].filter(Boolean),
    codeError,
  };
}

/** Counts usage when an order is created; refuses if the limit was reached meanwhile. */
async function recordUsage(applied, session) {
  for (const d of applied || []) {
    const result = await Discount.updateOne(
      { _id: d.id, $or: [{ usageLimit: null }, { usageLimit: { $exists: false } }, { $expr: { $lt: ["$usageCount", "$usageLimit"] } }] },
      { $inc: { usageCount: 1 } },
      { session },
    );
    assert(result.modifiedCount === 1, "A discount reached its usage limit. Review a new quote.", 409, "STALE_CHECKOUT_QUOTE");
  }
}

/**
 * Two discounts conflict when a customer could not tell which applies:
 * the same code, or two automatic discounts of the same kind, same target and
 * overlapping dates. Returns the conflicting discount or null.
 */
async function findConflict(input, id = null) {
  const overlaps = (a, b) =>
    (!a.startsAt || !b.endsAt || new Date(a.startsAt) <= new Date(b.endsAt)) &&
    (!b.startsAt || !a.endsAt || new Date(b.startsAt) <= new Date(a.endsAt));
  if (input.method === "CODE") {
    const same = await Discount.findOne({ code: input.code, ...(id ? { _id: { $ne: id } } : {}) }).lean();
    return same || null;
  }
  const kind = ORDER_TYPES.includes(input.type) ? ORDER_TYPES : SHIPPING_TYPES;
  const others = await Discount.find({ method: "AUTOMATIC", active: true, type: { $in: kind }, appliesTo: input.appliesTo, ...(id ? { _id: { $ne: id } } : {}) }).lean();
  const sameTarget = (d) =>
    input.appliesTo === "ALL" ||
    (input.appliesTo === "PRODUCTS" && d.productIds.some((p) => (input.productIds || []).map(String).includes(String(p)))) ||
    (input.appliesTo === "FAMILIES" && d.familyIds.some((f) => (input.familyIds || []).map(String).includes(String(f))));
  return input.active === false ? null : others.find((d) => sameTarget(d) && overlaps(d, input) && d.minQuantity === (input.minQuantity || 0) && d.minSubtotal === (input.minSubtotal || 0)) || null;
}

function validate(input) {
  assert(input.method !== "CODE" || /^[A-Z0-9_-]{3,40}$/.test(input.code || ""), "Discount code: 3–40 letters, digits, - or _");
  assert(SHIPPING_TYPES.includes(input.type) || ORDER_TYPES.includes(input.type), "Invalid discount type");
  assert(input.type === "FREE_SHIPPING" || (Number.isFinite(input.value) && input.value > 0), "Discount value required");
  assert(input.type !== "PERCENTAGE" || input.value <= 100, "A percentage cannot exceed 100");
  assert(!input.startsAt || !input.endsAt || new Date(input.startsAt) <= new Date(input.endsAt), "End date must follow start date");
  assert(input.appliesTo !== "PRODUCTS" || input.productIds?.length, "Choose at least one product");
  assert(input.appliesTo !== "FAMILIES" || input.familyIds?.length, "Choose at least one product family");
}

function statusOf(d, now = new Date()) {
  if (!d.active) return "DISABLED";
  if (d.startsAt && now < new Date(d.startsAt)) return "SCHEDULED";
  if (d.endsAt && now > new Date(d.endsAt)) return "EXPIRED";
  if (d.usageLimit != null && d.usageCount >= d.usageLimit) return "EXHAUSTED";
  return "ACTIVE";
}

module.exports = { evaluate, recordUsage, findConflict, validate, statusOf, amountFor, ORDER_TYPES, SHIPPING_TYPES };
