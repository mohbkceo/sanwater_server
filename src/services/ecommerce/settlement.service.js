// Cash-on-delivery settlement with delivery agencies.
//
// Delivered COD orders wait for the agency's remittance (settlement status
// AWAITING). A settlement records one remittance: the amount received and,
// per order, the cash collected, the agency fees withheld and the amount
// received. Lines that do not match what was expected stay visible as
// PARTIAL or DISCREPANCY until a later remittance settles them.
const mongoose = require("mongoose");
const Order = require("../../models/ecommerceOrder.model");
const { Counter } = require("../../models/commerceSupport.model");
const { Settlement } = require("../../models/commerceOperations.model");
const transaction = require("./transaction");
const dims = require("./dimensions");
const { assert, can, round } = require("./domain");

const TOLERANCE = 0.5;
const OPEN = ["AWAITING", "PARTIAL", "DISCREPANCY"];

function need(user) {
  assert(can(user, "ecommerce.finance"), "Finance permission required", 403);
}
async function nextNumber(session) {
  const year = new Date().getUTCFullYear();
  const counter = await Counter.findOneAndUpdate({ _id: `settlements-${year}` }, { $inc: { value: 1 } }, { upsert: true, new: true, session });
  return `ST-${year}-${String(counter.value).padStart(5, "0")}`;
}
const codAmount = (o) => round(Math.max(0, (o.financials?.total || 0) - (o.payment?.paid || 0) - (o.payment?.refunded || 0)));
// What the agency usually withholds: its own tariff for the delivery.
const defaultFees = (o) => round(o.shipment?.cost ?? o.delivery?.shippingFee ?? 0);

/** Orders an agency still owes money for. */
async function pending({ agency, includeUntracked = false, search } = {}, user) {
  need(user);
  const clauses = [
    { commercialStatus: { $in: ["DELIVERED", "RETURNED"] } },
    {
      $or: [
        { "settlement.status": { $in: OPEN } },
        dims.clause("settlement", "AWAITING"),
        ...(includeUntracked ? [{ "settlement.status": { $exists: false }, commercialStatus: "DELIVERED", "payment.method": { $in: ["COD", null] } }] : []),
      ],
    },
  ];
  if (agency) clauses.push({ "shipment.agency": { $regex: `^${String(agency).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } });
  if (search) {
    const term = String(search).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    clauses.push({ $or: [{ orderNumber: { $regex: term, $options: "i" } }, { "shipment.trackingNumber": { $regex: term, $options: "i" } }] });
  }
  const rows = await Order.find({ $and: clauses })
    .select("orderNumber customer financials payment delivery.shippingFee delivery.wilayaName shipment settlement commercialStatus")
    .sort({ "shipment.deliveredAt": 1, createdAt: 1 })
    .limit(500)
    .lean();
  return rows.map((o) => {
    const collected = o.commercialStatus === "DELIVERED" ? codAmount(o) : 0;
    const fees = defaultFees(o);
    const already = o.settlement?.received || 0;
    return {
      _id: o._id,
      orderNumber: o.orderNumber,
      customer: o.customer?.name,
      wilaya: o.delivery?.wilayaName,
      agency: o.shipment?.agency,
      trackingNumber: o.shipment?.trackingNumber,
      deliveredAt: o.shipment?.deliveredAt,
      lifecycle: o.commercialStatus,
      status: dims.settlementOf(o),
      collected,
      fees,
      alreadyReceived: already,
      expected: round(collected - fees - already),
    };
  });
}

async function create(input, user) {
  need(user);
  assert(input.agency?.trim(), "Agency required");
  assert(Number.isFinite(input.amount), "Amount received required");
  assert(input.lines?.length, "Add the orders this remittance covers");
  assert(new Set(input.lines.map((l) => String(l.orderId))).size === input.lines.length, "An order appears twice");
  return transaction(async (session) => {
    const orders = await Order.find({ _id: { $in: input.lines.map((l) => l.orderId) } }).session(session);
    assert(orders.length === input.lines.length, "Some orders were not found", 404);
    const lines = [];
    for (const line of input.lines) {
      const order = orders.find((o) => String(o._id) === String(line.orderId));
      assert(["DELIVERED", "RETURNED"].includes(order.commercialStatus), `${order.orderNumber} is not delivered or returned`, 409);
      assert(order.settlement?.status !== "SETTLED", `${order.orderNumber} is already settled`, 409);
      const collected = round(line.collected ?? (order.commercialStatus === "DELIVERED" ? codAmount(order) : 0));
      const fees = round(line.fees ?? defaultFees(order));
      const before = order.settlement?.received || 0;
      const expected = round(collected - fees - before);
      const received = round(line.received ?? expected);
      const diff = round(received - expected);
      const status = Math.abs(diff) <= TOLERANCE ? "SETTLED" : diff < 0 && received > 0 && !line.discrepancy ? "PARTIAL" : "DISCREPANCY";
      lines.push({ orderId: order._id, orderNumber: order.orderNumber, collected, fees, expected, received, status, note: line.note });
      // Cash the agency reports as collected is recorded on the order.
      const due = round(order.financials.total - (order.payment.paid + order.payment.collected - order.payment.refunded));
      if (order.commercialStatus === "DELIVERED" && collected > 0 && due > 0) {
        const add = Math.min(due, collected);
        order.payment.collected = round(order.payment.collected + add);
        order.events.push({ kind: "payment", actor: user.uid, at: new Date(), revision: order.revision, data: { paymentKind: "collected", amount: add, source: "settlement", before: order.commercialStatus, after: order.commercialStatus } });
      }
      order.settlement = {
        status,
        expected: round(collected - fees),
        received: round(before + received),
        fees,
        settlementIds: [...(order.settlement?.settlementIds || [])],
        settledAt: status === "SETTLED" ? new Date() : order.settlement?.settledAt,
      };
      if (order.shipment && order.shipment.cost == null) order.shipment.cost = fees;
    }
    const totals = {
      collected: round(lines.reduce((s, l) => s + l.collected, 0)),
      fees: round(lines.reduce((s, l) => s + l.fees, 0)),
      expected: round(lines.reduce((s, l) => s + l.expected, 0)),
      received: round(lines.reduce((s, l) => s + l.received, 0)),
    };
    totals.difference = round(input.amount - totals.received);
    const settlement = new Settlement({
      number: await nextNumber(session),
      agency: input.agency.trim(),
      reference: input.reference,
      receivedAt: input.receivedAt || new Date(),
      method: input.method || "BANK_TRANSFER",
      amount: round(input.amount),
      lines,
      totals,
      status: Math.abs(totals.difference) <= TOLERANCE && lines.every((l) => l.status === "SETTLED") ? "BALANCED" : "DISCREPANCY",
      note: input.note,
      createdBy: user.uid,
      history: [{ kind: "CREATED", actor: user.uid, at: new Date() }],
    });
    await settlement.save({ session });
    for (const order of orders) {
      order.settlement.settlementIds = [...(order.settlement.settlementIds || []), settlement._id];
      order.revision += 1;
      order.events.push({ kind: "settlement", actor: user.uid, at: new Date(), revision: order.revision, data: { settlementId: settlement._id, number: settlement.number, status: order.settlement.status, received: lines.find((l) => String(l.orderId) === String(order._id)).received, before: order.commercialStatus, after: order.commercialStatus } });
      await order.save({ session });
    }
    return settlement.toObject();
  });
}

async function list(query, user) {
  need(user);
  const filter = {};
  if (query.agency) filter.agency = String(query.agency);
  if (query.status) filter.status = String(query.status);
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
  const [rows, count, outstanding] = await Promise.all([
    Settlement.find(filter).select("-history -lines.note -lines.collected -lines.fees").sort({ receivedAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Settlement.countDocuments(filter),
    summary(user),
  ]);
  return { settlements: rows, count, page, limit, outstanding };
}

/** Outstanding COD per agency, for the settlement overview. */
async function summary(user) {
  need(user);
  const rows = await pending({}, user);
  const byAgency = new Map();
  for (const r of rows) {
    const key = r.agency || "—";
    const a = byAgency.get(key) || { agency: key, orders: 0, expected: 0, discrepancies: 0, oldest: null };
    a.orders += 1;
    a.expected = round(a.expected + r.expected);
    if (r.status === "DISCREPANCY") a.discrepancies += 1;
    if (r.deliveredAt && (!a.oldest || new Date(r.deliveredAt) < new Date(a.oldest))) a.oldest = r.deliveredAt;
    byAgency.set(key, a);
  }
  return { agencies: [...byAgency.values()].sort((a, b) => b.expected - a.expected), total: round(rows.reduce((s, r) => s + r.expected, 0)), orders: rows.length };
}

async function get(id, user) {
  need(user);
  assert(mongoose.isValidObjectId(id), "Invalid identifier", 400);
  const s = await Settlement.findById(id).lean();
  assert(s, "Settlement not found", 404);
  return s;
}

module.exports = { pending, create, list, get, summary, codAmount };
