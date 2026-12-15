// Returns and exchanges.
//
// A return record follows: REQUESTED -> APPROVED | REJECTED -> RETURNING ->
// RECEIVED -> (INSPECTING) -> COMPLETED. A shipment that comes back
// undelivered creates a DELIVERY_RETURN directly in RECEIVED. Returned units
// only go back to sellable stock through the inspection decision (restock,
// quarantine, damaged, discard), never automatically.
//
// The order keeps its own history: a full return of a delivered order moves
// its lifecycle to RETURNING/RETURNED (so it stops counting as revenue); a
// partial return leaves it DELIVERED and the refund reduces realised revenue.
// An exchange creates a linked replacement order with its own lifecycle,
// stock and payments.
const mongoose = require("mongoose");
const Order = require("../../models/ecommerceOrder.model");
const { Counter } = require("../../models/commerceSupport.model");
const { Return } = require("../../models/commerceOperations.model");
const transaction = require("./transaction");
const inventory = require("./inventory.service");
const storeSettings = require("./settings.service");
const { assert, can, round, hash } = require("./domain");

const ACTIVE = ["REQUESTED", "APPROVED", "RETURNING", "RECEIVED", "INSPECTING"];
const ORDER_RETURNABLE = ["DELIVERED"];
const NEXT = {
  approve: ["REQUESTED"],
  reject: ["REQUESTED", "APPROVED"],
  ship: ["APPROVED", "RETURNING"],
  receive: ["APPROVED", "RETURNING"],
  startInspection: ["RECEIVED"],
  inspect: ["RECEIVED", "INSPECTING"],
  cancel: ["REQUESTED", "APPROVED"],
};

async function nextNumber(session) {
  const year = new Date().getUTCFullYear();
  const counter = await Counter.findOneAndUpdate({ _id: `returns-${year}` }, { $inc: { value: 1 } }, { upsert: true, new: true, session });
  return `R-${year}-${String(counter.value).padStart(5, "0")}`;
}
function log(ret, kind, user, data = {}) {
  ret.history.push({ kind, actor: user?.uid, at: new Date(), status: ret.status, ...data });
}
function orderEvent(order, kind, user, data) {
  order.events.push({ kind, actor: user?.uid, at: new Date(), revision: order.revision, data });
}
const lineKey = (l) => `${l.productId}:${l.variantId}`;

/** Units of each order line already covered by other (non-closed) returns. */
async function returnedUnits(orderId, session, exceptId) {
  const others = await Return.find({ orderId, status: { $nin: ["REJECTED", "CANCELLED"] }, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).session(session).lean();
  const units = new Map();
  for (const r of others) for (const l of r.lines) units.set(lineKey(l), (units.get(lineKey(l)) || 0) + l.quantity);
  return units;
}

/** Summary state on the order, from all of its returns. */
async function syncOrder(order, session) {
  const all = await Return.find({ orderId: order._id }).sort({ createdAt: 1 }).session(session).lean();
  order.returnIds = all.map((r) => r._id);
  const active = all.filter((r) => ACTIVE.includes(r.status));
  const done = all.filter((r) => r.status === "COMPLETED");
  if (active.length) order.returnState = active.at(-1).status;
  else if (done.length) order.returnState = done.some((r) => r.full || r.type === "DELIVERY_RETURN") ? "COMPLETED" : "PARTIAL";
  else if (all.some((r) => r.status === "REJECTED")) order.returnState = "REJECTED";
  else order.returnState = "NONE";
  // Refund approved on returns and not yet paid back.
  const approved = all.filter((r) => !["REJECTED", "CANCELLED"].includes(r.status)).reduce((s, r) => s + (r.refund?.approved || 0) - (r.refund?.refunded || 0), 0);
  order.payment.refundDue = round(Math.max(0, approved));
}

function scopeFor(user) {
  assert(can(user, "ecommerce.view"), "Order access denied", 403);
  return can(user, "ecommerce.viewAll") ? {} : { $or: [{ assignment: user.uid }, { createdBy: user.uid }] };
}
async function loadOrder(orderId, user, session) {
  const order = await Order.findOne({ _id: orderId, ...scopeFor(user) }).session(session);
  assert(order, "Order not found in your scope", 404);
  return order;
}

/** Creates a customer return or exchange request on a delivered order. */
async function create(orderId, input, user) {
  assert(can(user, "ecommerce.returns"), "Returns permission required", 403);
  const result = await transaction(async (session) => {
    const order = await loadOrder(orderId, user, session);
    assert(ORDER_RETURNABLE.includes(order.commercialStatus), "Returns start once the order is delivered", 409);
    assert(["RETURN", "EXCHANGE"].includes(input.type), "Return type required");
    const already = await returnedUnits(order._id, session);
    const lines = (input.lines || []).filter((l) => l.quantity > 0).map((l) => {
      const item = order.items.find((i) => String(i.productId) === String(l.productId) && i.variantId === l.variantId);
      assert(item, "Returned product is not part of this order");
      const left = item.quantity - (already.get(lineKey(item)) || 0);
      assert(Number.isInteger(l.quantity) && l.quantity <= left, `Only ${left} unit(s) of ${item.name} can still be returned`, 409);
      return { productId: item.productId, variantId: item.variantId, name: item.name, sku: item.sku, options: item.options, unitPrice: round(item.lineTotal / item.quantity), quantity: l.quantity, trackStock: item.trackStock };
    });
    assert(lines.length, "Choose at least one product to return");
    const full = order.items.every((i) => {
      const line = lines.find((l) => lineKey(l) === lineKey(i));
      return (line?.quantity || 0) + (already.get(lineKey(i)) || 0) >= i.quantity;
    }) && already.size === 0;
    const merchandise = round(lines.reduce((s, l) => s + l.unitPrice * l.quantity, 0));
    const requested = input.type === "EXCHANGE" ? 0 : round(Math.min(input.refundRequested ?? merchandise, merchandise + (full ? order.financials.shippingFee : 0)));
    const ret = new Return({
      number: await nextNumber(session),
      orderId: order._id,
      orderNumber: order.orderNumber,
      customerId: order.customerId,
      customer: { name: order.customer.name, phone: order.customer.phone },
      type: input.type,
      reason: input.reason,
      reasonNote: input.reasonNote,
      status: "REQUESTED",
      full,
      lines,
      shipping: input.shipping || {},
      refund: { requested, approved: 0, refunded: 0 },
      attachments: input.attachments || [],
      responsible: input.responsible || user.uid,
      createdBy: user.uid,
    });
    log(ret, "CREATED", user, { reason: input.reason });
    if (input.approve) {
      ret.status = "APPROVED";
      ret.refund.approved = requested;
      log(ret, "APPROVED", user, { refund: requested });
    }
    await ret.save({ session });
    await syncOrder(order, session);
    order.revision += 1;
    orderEvent(order, "return", user, { returnId: ret._id, number: ret.number, type: ret.type, status: ret.status, before: order.commercialStatus, after: order.commercialStatus });
    await order.save({ session });
    return ret.toObject();
  });
  if (input.type === "EXCHANGE" && input.exchangeItems?.length && result.status === "APPROVED")
    return { ...result, exchange: await createReplacement(result._id, { items: input.exchangeItems, waiveShipping: input.waiveShipping }, user).catch((error) => ({ error: error.message })) };
  return result;
}

/** Moves a return along its workflow. */
async function act(returnId, input, user) {
  assert(can(user, "ecommerce.returns"), "Returns permission required", 403);
  return transaction(async (session) => {
    const ret = await Return.findById(returnId).session(session);
    assert(ret, "Return not found", 404);
    const order = await loadOrder(ret.orderId, user, session);
    assert(ret.revision === input.revision, "Return changed. Reload before retrying.", 409, "STALE_REVISION");
    assert((NEXT[input.action] || []).includes(ret.status), "This step is not available for the return's current status", 409);
    const before = ret.status;
    if (input.action === "approve") {
      const cap = round(ret.lines.reduce((s, l) => s + l.unitPrice * l.quantity, 0) + (ret.full ? order.financials.shippingFee : 0));
      const amount = ret.type === "EXCHANGE" ? 0 : round(input.refundApproved ?? ret.refund.requested);
      assert(amount >= 0 && amount <= cap, "Refund cannot exceed the returned value");
      ret.refund.approved = amount;
      ret.status = "APPROVED";
    } else if (input.action === "reject" || input.action === "cancel") {
      assert(input.note?.trim(), "Reason required");
      ret.status = input.action === "reject" ? "REJECTED" : "CANCELLED";
      ret.refund.approved = 0;
    } else if (input.action === "ship") {
      ret.shipping = { ...ret.shipping.toObject(), ...(input.shipping || {}) };
      ret.status = "RETURNING";
      // A full return of a delivered order: the order is coming back.
      if (ret.full && order.commercialStatus === "DELIVERED") {
        order.commercialStatus = "RETURNING";
        orderEvent(order, "transition", user, { target: "RETURNING", reason: `Return ${ret.number}`, before: "DELIVERED", after: "RETURNING", returnId: ret._id });
      }
    } else if (input.action === "receive") {
      if (input.shipping) ret.shipping = { ...ret.shipping.toObject(), ...input.shipping };
      ret.status = "RECEIVED";
      if (ret.full && ["DELIVERED", "RETURNING"].includes(order.commercialStatus)) {
        const from = order.commercialStatus;
        order.commercialStatus = "RETURNED";
        order.fulfillment.stage = "RETURNED_AWAITING_INSPECTION";
        orderEvent(order, "transition", user, { target: "RETURNED", reason: `Return ${ret.number}`, before: from, after: "RETURNED", returnId: ret._id });
      }
      // Store setting: without required inspection, received goods go
      // straight back to sellable stock.
      if (!(await storeSettings.operations()).orders.inspectionRequired) {
        for (const line of ret.lines) Object.assign(line, { condition: "GOOD", decision: "RESTOCK", decidedQuantity: line.quantity });
        await inventory.applyReturnDecisions(ret, order, user, session);
        ret.inspection = { result: "ACCEPTED", note: "Restocked on reception (inspection not required)", by: user.uid, at: new Date() };
        ret.status = "COMPLETED";
        if (order.commercialStatus === "RETURNED") order.inventoryState = "RESTOCKED";
      }
    } else if (input.action === "startInspection") {
      ret.status = "INSPECTING";
    } else if (input.action === "inspect") {
      // Every line gets a condition and a stock decision.
      const decisions = new Map((input.lines || []).map((l) => [lineKey(l), l]));
      for (const line of ret.lines) {
        const d = decisions.get(lineKey(line));
        assert(d && ["RESTOCK", "QUARANTINE", "DAMAGED", "DISCARD"].includes(d.decision), `Decide what happens to ${line.name}`);
        line.condition = d.condition || "UNKNOWN";
        line.decision = d.decision;
        line.decidedQuantity = line.quantity;
      }
      const restocked = ret.lines.every((l) => l.decision === "RESTOCK");
      const none = ret.lines.every((l) => l.decision !== "RESTOCK");
      ret.inspection = { result: input.result || (restocked ? "ACCEPTED" : none ? "REJECTED" : "PARTIAL"), note: input.note, by: user.uid, at: new Date() };
      if (input.refundApproved !== undefined && ret.type !== "EXCHANGE") {
        const cap = round(ret.lines.reduce((s, l) => s + l.unitPrice * l.quantity, 0) + (ret.full ? order.financials.shippingFee : 0));
        assert(input.refundApproved >= ret.refund.refunded && input.refundApproved <= cap, "Refund cannot exceed the returned value");
        ret.refund.approved = round(input.refundApproved);
      }
      if (input.returnCost !== undefined) ret.shipping.cost = input.returnCost;
      await inventory.applyReturnDecisions(ret, order, user, session);
      ret.status = "COMPLETED";
      // Stock state of the order once every returned unit was decided.
      const allReturns = await Return.find({ orderId: order._id, _id: { $ne: ret._id }, status: { $in: ACTIVE } }).session(session).lean();
      if (["RETURNED"].includes(order.commercialStatus) && !allReturns.length)
        order.inventoryState = restocked ? "RESTOCKED" : "INSPECTED";
    }
    ret.revision += 1;
    log(ret, input.action.toUpperCase(), user, { note: input.note, before });
    await ret.save({ session });
    await syncOrder(order, session);
    order.revision += 1;
    orderEvent(order, "return", user, { returnId: ret._id, number: ret.number, action: input.action, status: ret.status, note: input.note, before: order.commercialStatus, after: order.commercialStatus });
    await order.save({ session });
    return ret.toObject();
  });
}

/** Called by the order lifecycle when a shipment comes back (RETURNED). */
async function onShipmentReturned(order, reason, user, session) {
  const active = await Return.findOne({ orderId: order._id, status: { $in: ["REQUESTED", "APPROVED", "RETURNING"] } }).session(session);
  if (active) {
    active.status = "RECEIVED";
    active.revision += 1;
    log(active, "RECEIVE", user, { note: reason });
    await active.save({ session });
  } else {
    const refused = order.shipment?.status === "REFUSED" || (order.shipment?.history || []).some((h) => h.status === "REFUSED") || /refus/i.test(reason || "");
    const ret = new Return({
      number: await nextNumber(session),
      orderId: order._id,
      orderNumber: order.orderNumber,
      customerId: order.customerId,
      customer: { name: order.customer?.name, phone: order.customer?.phone },
      type: "DELIVERY_RETURN",
      reason: refused ? "REFUSED_DELIVERY" : "FAILED_DELIVERY",
      reasonNote: reason,
      status: "RECEIVED",
      full: true,
      lines: order.items.map((i) => ({ productId: i.productId, variantId: i.variantId, name: i.name, sku: i.sku, options: i.options, unitPrice: round(i.lineTotal / i.quantity), quantity: i.quantity, trackStock: i.trackStock })),
      shipping: { agency: order.shipment?.agency, trackingNumber: order.shipment?.trackingNumber, cost: 0, paidBy: "STORE" },
      responsible: user?.uid,
      createdBy: user?.uid,
    });
    log(ret, "CREATED", user, { reason: ret.reason, note: reason });
    await ret.save({ session });
  }
  await syncOrder(order, session);
  if (!(await storeSettings.operations()).orders.inspectionRequired) {
    await restockAll(order, "Restocked on reception (inspection not required)", user, session);
    order.inventoryState = "RESTOCKED";
  }
}

/**
 * One-step inspection used by the order's "restock" action: every unit of the
 * order's received returns was inspected and goes back to sellable stock.
 */
async function restockAll(order, reason, user, session) {
  const open = await Return.find({ orderId: order._id, status: { $in: ["RECEIVED", "INSPECTING"] } }).session(session);
  assert(open.length, "No received return is waiting for inspection", 409);
  for (const ret of open) {
    for (const line of ret.lines) {
      line.condition = "GOOD";
      line.decision = "RESTOCK";
      line.decidedQuantity = line.quantity;
    }
    ret.inspection = { result: "ACCEPTED", note: reason, by: user.uid, at: new Date() };
    await inventory.applyReturnDecisions(ret, order, user, session);
    ret.status = "COMPLETED";
    ret.revision += 1;
    log(ret, "INSPECT", user, { note: reason, restockAll: true });
    await ret.save({ session });
  }
  await syncOrder(order, session);
}

/** Keeps the refunded amount of returns in step with order refunds. */
async function onRefund(order, amount, session) {
  let left = amount;
  const open = await Return.find({ orderId: order._id, status: { $nin: ["REJECTED", "CANCELLED"] } }).sort({ createdAt: 1 }).session(session);
  for (const ret of open) {
    const due = round((ret.refund.approved || 0) - (ret.refund.refunded || 0));
    if (due <= 0 || left <= 0) continue;
    const part = Math.min(due, left);
    ret.refund.refunded = round(ret.refund.refunded + part);
    left = round(left - part);
    await ret.save({ session });
  }
}

/**
 * Creates the replacement order of an exchange: same customer and delivery,
 * chosen items at the agreed price (0 by default) and the normal lifecycle.
 */
async function createReplacement(returnId, { items, waiveShipping = false }, user) {
  assert(can(user, "ecommerce.returns") && can(user, "ecommerce.create"), "Exchange permission required", 403);
  const ret = await Return.findById(returnId).lean();
  assert(ret && ret.type === "EXCHANGE", "Exchange not found", 404);
  assert(!ret.exchangeOrderId, "A replacement order already exists", 409);
  assert(!["REJECTED", "CANCELLED", "REQUESTED"].includes(ret.status), "Approve the exchange first", 409);
  const original = await Order.findOne({ _id: ret.orderId, ...scopeFor(user) }).lean();
  assert(original, "Order not found in your scope", 404);
  const pricing = require("./pricing.service");
  const orders = require("./order.service");
  const input = {
    customer: { name: original.customer.name, phone: original.customer.phone, email: original.customer.email || "" },
    delivery: {
      wilayaCode: original.delivery.wilayaCode,
      communeCode: original.delivery.communeCode,
      deliveryType: original.delivery.deliveryType,
      ...(original.delivery.deliveryType === "home" ? { address: original.delivery.address } : { officeCode: original.delivery.office?.code }),
    },
    items: items.map((i) => ({
      productId: String(i.productId),
      variantId: i.variantId,
      quantity: i.quantity,
      overrideUnitPrice: i.unitPrice ?? 0,
      overrideReason: `Exchange ${ret.number} for order ${original.orderNumber}`,
    })),
    internalNote: `Replacement for exchange ${ret.number} (order ${original.orderNumber})${waiveShipping ? " — delivery fee waived" : ""}`,
  };
  const exchangeUser = { ...user, permissions: [...new Set([...(user.permissions || []), "ecommerce.overridePrice"])] };
  const quote = await pricing.calculate(input, exchangeUser);
  const created = await orders.create(
    { ...input, expectedQuote: quote.quoteFingerprint },
    `exchange-${ret._id}-${hash(items).slice(0, 12)}`,
    exchangeUser,
    { source: "exchange", sourceRecord: `exchange:${ret._id}`, exchangeOf: original._id },
  );
  await transaction(async (session) => {
    await Return.updateOne({ _id: ret._id, exchangeOrderId: null }, { $set: { exchangeOrderId: created._id }, $push: { history: { kind: "REPLACEMENT_CREATED", actor: user.uid, at: new Date(), orderId: created._id, orderNumber: created.orderNumber } } }, { session });
    await Order.updateOne({ _id: original._id }, { $addToSet: { exchangeOrderIds: created._id }, $push: { events: { kind: "exchange", actor: user.uid, at: new Date(), data: { returnId: ret._id, orderId: created._id, orderNumber: created.orderNumber } } } }, { session });
  });
  return { _id: created._id, orderNumber: created.orderNumber };
}

async function list(query, user) {
  const scope = scopeFor(user);
  const filter = {};
  if (query.status) filter.status = { $in: String(query.status).split(",") };
  if (query.type) filter.type = String(query.type);
  if (query.orderId && mongoose.isValidObjectId(query.orderId)) filter.orderId = query.orderId;
  if (query.search) {
    const term = String(query.search).slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = [{ number: { $regex: term, $options: "i" } }, { orderNumber: { $regex: term, $options: "i" } }, { "customer.name": { $regex: term, $options: "i" } }, { "customer.phone": { $regex: term.replace(/^0/, "") } }];
  }
  if (Object.keys(scope).length) filter.orderId = { $in: await Order.find(scope).distinct("_id") };
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
  const { thresholds } = await storeSettings.operations();
  const [rows, count, byStatus] = await Promise.all([
    Return.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Return.countDocuments(filter),
    Return.aggregate([{ $match: Object.keys(scope).length ? { orderId: filter.orderId } : {} }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
  ]);
  const overdueBefore = new Date(Date.now() - thresholds.inspectionDays * 86400e3);
  return {
    returns: rows.map((r) => ({ ...r, overdue: ["RECEIVED", "INSPECTING"].includes(r.status) && new Date(r.updatedAt) < overdueBefore })),
    count,
    page,
    limit,
    counts: Object.fromEntries(byStatus.map((r) => [r._id, r.n])),
  };
}

async function get(id, user) {
  const ret = await Return.findById(id).lean();
  assert(ret, "Return not found", 404);
  const order = await Order.findOne({ _id: ret.orderId, ...scopeFor(user) }).select("orderNumber commercialStatus customer items financials payment delivery shipment returnState exchangeOrderIds").lean();
  assert(order, "Return not found in your scope", 404);
  return { ...ret, order };
}

module.exports = { create, act, list, get, onShipmentReturned, onRefund, restockAll, createReplacement, syncOrder, ACTIVE };
