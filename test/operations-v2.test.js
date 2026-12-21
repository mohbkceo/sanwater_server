// Operations V2: independent order dimensions, delivery updates, holds,
// fulfilment stages, confirmation queue, returns/exchanges with inspection,
// COD settlements, inventory adjustments, store discounts, drafts, abandoned
// checkouts, filters with legacy fallbacks, the backfill plan and the
// Action Center.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const request = require("supertest");
const Product = require("../src/models/product.model");
const Shipping = require("../src/models/shippingConfig.model");
const Order = require("../src/models/ecommerceOrder.model");
const Customer = require("../src/models/customer.model");
const User = require("../src/models/user.model");
const { Counter, StockMovement, CommerceSettings } = require("../src/models/commerceSupport.model");
const ops = require("../src/models/commerceOperations.model");
const domain = require("../src/services/ecommerce/domain");
const dims = require("../src/services/ecommerce/dimensions");
const pricing = require("../src/services/ecommerce/pricing.service");
const catalog = require("../src/services/ecommerce/catalog.service");
const orders = require("../src/services/ecommerce/order.service");
const returns = require("../src/services/ecommerce/returns.service");
const settlements = require("../src/services/ecommerce/settlement.service");
const inventory = require("../src/services/ecommerce/inventory.service");
const actionCenter = require("../src/services/ecommerce/actionCenter.service");
const migration = require("../src/scripts/migrate-operations-v2");
const TokenServices = require("../src/services/tokenServices");

let repl, user, product, second, app;
const key = () => randomUUID();
const cookieFor = (id) => `access_token=${id}; csrf_token=ops-test`;
const variant = (p = product) => p.commerce.variants[0].id;
const stockOf = async (p = product) => (await Product.findById(p._id).lean()).commerce.variants[0].quantity;

async function create(phone = "0550123456", { quantity = 1, items, discountCode, by = user } = {}) {
  const input = {
    items: items || [{ productId: String(product._id), variantId: variant(), quantity }],
    delivery: { wilayaCode: "16", communeCode: "01", deliveryType: "home", address: "12 Rue Test" },
    ...(discountCode ? { discountCode } : {}),
  };
  const quote = await pricing.calculate(input, by);
  return orders.create({ ...input, customer: { name: `Client ${phone.slice(-3)}`, phone }, expectedQuote: quote.quoteFingerprint }, key(), by);
}
const act = (o, action, data = {}, as = user) => orders.act(o._id, { revision: o.revision, requestId: key(), action, ...data }, as);
const move = async (o, ...targets) => {
  for (const target of targets)
    o = await act(o, "transition", { target, ...(["CANCELLED", "RETURNING"].includes(target) ? { reason: "Test" } : {}) });
  return o;
};
async function delivered(phone, opts) {
  let o = await move(await create(phone, opts), "CONFIRMED", "PREPARING", "READY_TO_SHIP");
  o = await act(o, "shipment", { agency: "NOEST Express", trackingNumber: `TRK-${phone}` });
  return act(o, "delivery", { deliveryStatus: "DELIVERED" });
}

before(
  async () => {
    process.env.NODE_ENV = "production";
    process.env.PUBLIC_KEY = "test";
    repl = await MongoMemoryReplSet.create({ replSet: { count: 1 }, binary: { version: "7.0.14" } });
    await mongoose.connect(repl.getUri());
    await Promise.all([Product, Shipping, Order, Customer, User, Counter, StockMovement, CommerceSettings, ...Object.values(ops)].map((m) => m.init()));
    const staff = await User.create({ fullName: "Ops Admin", email: "ops2@example.test", password: "test-only", role: "super_admin" });
    user = { uid: staff._id, role: "super_admin", email: staff.email };
    await Shipping.create({
      _id: "noest",
      revision: 1,
      wilayas: [{
        code: "16", name: "Alger", homePrice: 400, homeEnabled: true, stopDeskEnabled: true, stopDeskPrice: 250,
        communes: [{ code: "01", name: "Centre", homeEnabled: true, stopDeskEnabled: true, offices: [{ code: "A", name: "Office A", address: "Desk", enabled: true }] }],
      }],
    });
    const make = (name, price) => catalog.save(null, {
      revision: 0, name, productId: `P-${key().slice(0, 6)}`, basePrice: price, salesMode: "ecommerce",
      commerce: { published: true, options: [], variants: domain.generateVariants([]).map((v) => ({ ...v, trackStock: true, quantity: 50 })) },
    }, user);
    product = await make("Mitigeur", 1000);
    second = await make("Douchette", 2000);
    app = require("../src/app");
  },
  { timeout: 180000 },
);
after(async () => {
  await mongoose.disconnect();
  if (repl) await repl.stop();
});
beforeEach(async () => {
  await Promise.all([Order.deleteMany({}), ops.Return.deleteMany({}), ops.Discount.deleteMany({}), ops.Settlement.deleteMany({}), CommerceSettings.deleteMany({}), ops.CheckoutSession.deleteMany({})]);
});

test("dimensions stay independent: completed, delivered, COD collected and awaiting remittance at once", async () => {
  let o = await delivered("0550100001");
  assert.equal(o.commercialStatus, "DELIVERED");
  assert.equal(o.dimensions.commercial, "COMPLETED");
  assert.equal(o.dimensions.delivery, "DELIVERED");
  assert.equal(o.dimensions.payment, "COD_PENDING", "delivery does not imply payment");
  assert.equal(o.dimensions.settlement, "AWAITING");
  o = await act(o, "payment", { amount: o.financials.total, paymentKind: "collected" });
  assert.deepEqual(
    [o.dimensions.commercial, o.dimensions.delivery, o.dimensions.payment, o.dimensions.settlement, o.dimensions.confirmation, o.dimensions.fulfillment],
    ["COMPLETED", "DELIVERED", "COD_COLLECTED", "AWAITING", "CONFIRMED", "FULFILLED"],
  );
  assert.ok(o.shipment.deliveredAt && o.shipment.shippedAt);
});

test("one delivery update moves the lifecycle along the right path and keeps a history", async () => {
  let o = await move(await create("0550100011"), "CONFIRMED", "PREPARING", "READY_TO_SHIP");
  assert.ok(!o.availableOperations.includes("delivery"), "no delivery updates before a tracking number");
  o = await act(o, "shipment", { agency: "NOEST Express", trackingNumber: "T-11", shippingCost: 350 });
  assert.equal(o.dimensions.delivery, "AWAITING_PICKUP");
  o = await act(o, "delivery", { deliveryStatus: "AT_AGENCY" });
  assert.equal(o.commercialStatus, "SHIPPED", "READY_TO_SHIP -> SHIPPED implied");
  assert.equal(o.inventoryState, "CONSUMED");
  assert.equal(o.dimensions.delivery, "AT_AGENCY");
  o = await act(o, "delivery", { deliveryStatus: "ATTEMPTED", note: "Customer absent" });
  assert.equal(o.commercialStatus, "FAILED_DELIVERY");
  o = await act(o, "delivery", { deliveryStatus: "RESCHEDULED", rescheduledFor: new Date(Date.now() + 86400e3).toISOString() });
  assert.equal(o.dimensions.delivery, "RESCHEDULED");
  // Failed attempt can end in delivery directly (new transition).
  o = await act(o, "delivery", { deliveryStatus: "DELIVERED", collected: true });
  assert.equal(o.commercialStatus, "DELIVERED");
  assert.equal(o.payment.collected, o.financials.total, "cash collected recorded in the same step");
  assert.deepEqual(o.shipment.history.map((h) => h.status), ["REGISTERED", "AT_AGENCY", "ATTEMPTED", "RESCHEDULED", "DELIVERED"]);
  assert.equal(o.shipment.cost, 350);
  await assert.rejects(act(o, "delivery", { deliveryStatus: "IN_TRANSIT" }), /Delivery updates start/);
});

test("lost shipments become a critical issue and returning needs a reason", async () => {
  let o = await move(await create("0550100021"), "CONFIRMED", "PREPARING", "READY_TO_SHIP");
  o = await act(o, "shipment", { agency: "NOEST Express", trackingNumber: "T-21" });
  o = await act(o, "delivery", { deliveryStatus: "IN_TRANSIT" });
  await assert.rejects(act(o, "delivery", { deliveryStatus: "RETURNING" }), /Reason required/);
  o = await act(o, "delivery", { deliveryStatus: "LOST", note: "Agency cannot find parcel" });
  assert.equal(o.dimensions.delivery, "LOST");
  assert.equal(o.issues.at(-1).type, "LOST_SHIPMENT");
  assert.equal(o.blocked, true);
  assert.ok(!o.availableActions.includes("OUT_FOR_DELIVERY"), "blocked orders cannot move forward");
});

test("holds block confirmation and progress until released", async () => {
  let o = await create("0550100031");
  o = await act(o, "hold", { reason: "Customer asked to wait" });
  assert.equal(o.dimensions.commercial, "ON_HOLD");
  assert.ok(!o.availableActions.includes("CONFIRMED"));
  await assert.rejects(act(o, "hold", { reason: "again" }), /Hold unavailable/);
  o = await act(o, "release");
  assert.ok(o.availableActions.includes("CONFIRMED"));
  assert.equal(o.dimensions.commercial, "NEW");
});

test("awaiting stock and production stages block ready-to-ship; packing needs finished production", async () => {
  let o = await move(await create("0550100041"), "CONFIRMED");
  o = await act(o, "fulfillmentStage", { stage: "AWAITING_STOCK" });
  assert.equal(o.dimensions.fulfillment, "AWAITING_STOCK");
  o = await move(o, "PREPARING");
  assert.equal(o.fulfillment.stage, "AWAITING_STOCK", "waiting stage kept when preparation starts");
  assert.ok(!o.availableActions.includes("READY_TO_SHIP"));
  o = await act(o, "fulfillmentStage", { stage: "PACKED" });
  assert.equal(o.dimensions.fulfillment, "PACKED");
  assert.ok(o.availableActions.includes("READY_TO_SHIP"));
  await assert.rejects(act(o, "fulfillmentStage", { stage: "AWAITING_PRODUCTION" }), /does not require production/);
  const c = await orders.counts({}, user);
  assert.equal(c.awaitingStock, 0);
  assert.equal(c.preparing, 1);
});

test("confirmation status is persisted, derived for legacy orders and filterable either way", async () => {
  let o = await create("0550100051");
  assert.equal(o.confirmation.status, "PENDING");
  o = await act(o, "confirmation", { outcome: "NO_ANSWER" });
  assert.equal(o.confirmation.status, "NO_ANSWER");
  o = await act(o, "confirmation", { outcome: "POSTPONED", followUpAt: new Date(Date.now() + 3600e3).toISOString() });
  assert.equal(o.dimensions.confirmation, "CALLBACK");
  // Legacy order without the persisted field.
  const legacy = await create("0550100052");
  await act(legacy, "confirmation", { outcome: "NO_ANSWER" });
  await Order.updateOne({ _id: legacy._id }, { $unset: { "confirmation.status": "", "confirmation.lastAttemptAt": "" } });
  const list = (q) => Order.countDocuments(orders.filters(q, user));
  assert.equal(await list({ confirmationStatus: "NO_ANSWER" }), 1, "legacy order found through its attempts");
  assert.equal(await list({ confirmationStatus: "CALLBACK" }), 1);
  assert.equal(await list({ confirmationStatus: "NO_ANSWER,CALLBACK" }), 2);
  assert.equal(await list({ view: "confirming" }), 2);
  assert.throws(() => orders.filters({ confirmationStatus: "NOPE" }, user), /Invalid confirmationStatus/);
  // The backfill plan derives the same value and never overwrites.
  const raw = await Order.findById(legacy._id).lean();
  assert.equal(migration.orderChanges(raw)["confirmation.status"], "NO_ANSWER");
  assert.equal(migration.orderChanges(await Order.findById(o._id).lean()), null);
  await migration.run({ apply: true, permissions: false, db: mongoose.connection.db });
  assert.equal((await Order.findById(legacy._id).lean()).confirmation.status, "NO_ANSWER");
});

test("confirmation queue serves callbacks first, claims orders and never gives one order to two agents", async () => {
  const agentDoc = await User.create({ fullName: "Agent Q", email: `q${key().slice(0, 4)}@example.test`, password: "x", role: "admin", permissions: ["ecommerce.view", "ecommerce.viewAll", "ecommerce.confirm"] });
  const agent = { uid: agentDoc._id, role: "admin", permissions: agentDoc.permissions };
  const fresh = await create("0550100061");
  const callback = await act(await create("0550100062"), "confirmation", { outcome: "POSTPONED", followUpAt: new Date(Date.now() + 1000).toISOString() });
  await Order.updateOne({ _id: callback._id }, { $set: { "confirmation.followUpAt": new Date(Date.now() - 60000) } });
  const first = await orders.confirmationQueue(user);
  assert.equal(String(first._id), String(callback._id), "due callback first");
  assert.equal(first.dimensions.confirmation, "IN_PROGRESS");
  const second2 = await orders.confirmationQueue(agent);
  assert.equal(String(second2._id), String(fresh._id), "claimed order skipped for the other agent");
  assert.equal(await orders.confirmationQueue(agent, { skip: [String(fresh._id)] }), null);
  // Recording an outcome releases the claim.
  const latest = await Order.findById(first._id).lean();
  const done = await orders.act(first._id, { revision: latest.revision, requestId: key(), action: "confirmation", outcome: "NO_ANSWER" }, user);
  assert.equal(done.confirmation.claimedBy, null);
  const stats = await orders.confirmationStats(user);
  assert.equal(stats.today.calls, 2, "the earlier callback attempt and this one");
  assert.equal(stats.queue.total, 2);
});

test("partial return: no stock change before inspection, line decisions restock or quarantine", async () => {
  let o = await delivered("0550100071", { quantity: 3 });
  const afterSale = await stockOf();
  await assert.rejects(returns.create(o._id, { type: "RETURN", reason: "DAMAGED", lines: [{ productId: product._id, variantId: variant(), quantity: 4 }] }, user), /can still be returned/);
  let ret = await returns.create(o._id, { type: "RETURN", reason: "DAMAGED", lines: [{ productId: String(product._id), variantId: variant(), quantity: 2 }] }, user);
  assert.equal(ret.status, "REQUESTED");
  assert.equal(ret.full, false);
  assert.equal(ret.refund.requested, 2000);
  ret = await returns.act(ret._id, { revision: ret.revision, action: "approve", refundApproved: 1500 }, user);
  ret = await returns.act(ret._id, { revision: ret.revision, action: "ship", shipping: { agency: "NOEST Express", trackingNumber: "R-1", cost: 300, paidBy: "STORE" } }, user);
  ret = await returns.act(ret._id, { revision: ret.revision, action: "receive" }, user);
  o = await Order.findById(o._id).lean();
  assert.equal(o.commercialStatus, "DELIVERED", "partial return keeps the order delivered");
  assert.equal(o.returnState, "RECEIVED");
  assert.equal(await stockOf(), afterSale, "nothing restocked before inspection");
  assert.equal(dims.paymentOf(o), "REFUND_PENDING");
  await assert.rejects(returns.act(ret._id, { revision: ret.revision, action: "inspect", lines: [] }, user), /Decide what happens/);
  // Only one line exists; restock it.
  ret = await returns.act(ret._id, { revision: ret.revision, action: "inspect", lines: [{ productId: String(product._id), variantId: variant(), condition: "GOOD", decision: "RESTOCK" }] }, user);
  assert.equal(ret.status, "COMPLETED");
  assert.equal(await stockOf(), afterSale + 2);
  o = await Order.findById(o._id).lean();
  assert.equal(o.returnState, "PARTIAL");
  assert.equal(o.payment.refundDue, 1500);
  // Refund paid through the order clears the due amount on both records.
  const collected = await act(orders.present(o, user), "payment", { amount: o.financials.total, paymentKind: "collected" });
  assert.equal(collected.dimensions.payment, "REFUND_PENDING", "approved refund still owed");
  const refunded = await act(collected, "payment", { amount: 1500, paymentKind: "refunded" });
  assert.equal(refunded.dimensions.payment, "PARTIALLY_REFUNDED");
  assert.equal(refunded.payment.refundDue, 0);
  assert.equal((await ops.Return.findById(ret._id).lean()).refund.refunded, 1500);
  const moves = await StockMovement.find({ returnId: ret._id }).lean();
  assert.deepEqual(moves.map((m) => [m.kind, m.quantity]), [["RESTOCK", 2]]);
});

test("refused delivery creates a delivery return; damaged units go to a non-sellable bucket", async () => {
  let o = await move(await create("0550100081", { quantity: 2 }), "CONFIRMED", "PREPARING", "READY_TO_SHIP");
  o = await act(o, "shipment", { agency: "NOEST Express", trackingNumber: "T-81" });
  o = await act(o, "delivery", { deliveryStatus: "REFUSED", note: "Refused at door" });
  o = await act(o, "delivery", { deliveryStatus: "RETURNING", reason: "Refused" });
  const beforeReturn = await stockOf();
  o = await act(o, "delivery", { deliveryStatus: "RETURNED" });
  assert.equal(o.commercialStatus, "RETURNED");
  assert.equal(o.dimensions.return, "RECEIVED");
  assert.equal(o.inventoryState, "CONSUMED");
  assert.ok(o.availableOperations.includes("restock"), "one-step restock still offered; it completes the return inspection");
  const [ret] = (await returns.list({ orderId: String(o._id) }, user)).returns;
  assert.equal(ret.type, "DELIVERY_RETURN");
  assert.equal(ret.reason, "REFUSED_DELIVERY");
  const done = await returns.act(ret._id, { revision: ret.revision, action: "inspect", lines: [{ productId: String(product._id), variantId: variant(), condition: "DAMAGED", decision: "DAMAGED" }] }, user);
  assert.equal(done.inspection.result, "REJECTED");
  assert.equal(await stockOf(), beforeReturn, "damaged units are not sellable");
  const item = await ops.InventoryItem.findOne({ productId: product._id, variantId: variant() }).lean();
  assert.equal(item.damaged, 2);
  assert.equal((await Order.findById(o._id).lean()).inventoryState, "INSPECTED");
  const stock = await inventory.overview({ productId: product._id }, { lowStock: 5 });
  assert.equal(stock.rows[0].damaged, 2);
});

test("full customer return moves the order to RETURNED; exchanges create a linked replacement order", async () => {
  let o = await delivered("0550100091");
  let ret = await returns.create(o._id, { type: "RETURN", reason: "CHANGED_MIND", approve: true, lines: [{ productId: String(product._id), variantId: variant(), quantity: 1 }] }, user);
  assert.equal(ret.full, true);
  ret = await returns.act(ret._id, { revision: ret.revision, action: "ship", shipping: { cost: 250 } }, user);
  assert.equal((await Order.findById(o._id).lean()).commercialStatus, "RETURNING");
  ret = await returns.act(ret._id, { revision: ret.revision, action: "receive" }, user);
  o = await Order.findById(o._id).lean();
  assert.equal(o.commercialStatus, "RETURNED");
  assert.equal(o.returnState, "RECEIVED");

  const ex = await delivered("0550100092");
  const exchange = await returns.create(ex._id, {
    type: "EXCHANGE", reason: "WRONG_ITEM", approve: true,
    lines: [{ productId: String(product._id), variantId: variant(), quantity: 1 }],
    exchangeItems: [{ productId: String(second._id), variantId: variant(second), quantity: 1 }],
  }, user);
  assert.ok(exchange.exchange?.orderNumber, JSON.stringify(exchange.exchange));
  const replacement = await Order.findById(exchange.exchange._id).lean();
  assert.equal(replacement.source, "exchange");
  assert.equal(String(replacement.exchangeOf), String(ex._id));
  assert.equal(replacement.items[0].unitPrice, 0);
  assert.equal(replacement.commercialStatus, "NEW", "replacement follows its own lifecycle");
  const original = await Order.findById(ex._id).lean();
  assert.equal(String(original.exchangeOrderIds[0]), String(replacement._id));
  assert.equal(original.commercialStatus, "DELIVERED", "original keeps its financial history");
  await assert.rejects(returns.createReplacement(exchange._id, { items: [{ productId: String(second._id), variantId: variant(second), quantity: 1 }] }, user), /already exists/);
});

test("settlements reconcile agency remittances with partial payments and discrepancies", async () => {
  const a = await delivered("0550100101");
  const b = await delivered("0550100102");
  const pending = await settlements.pending({ agency: "noest express" }, user);
  assert.equal(pending.length, 2);
  assert.equal(pending[0].collected, a.financials.total);
  assert.equal(pending[0].fees, 400, "agency tariff withheld by default");
  const s = await settlements.create({
    agency: "NOEST Express", amount: (a.financials.total - 400) + 500, reference: "VIR-1",
    lines: [{ orderId: String(a._id) }, { orderId: String(b._id), received: 500 }],
  }, user);
  assert.equal(s.lines[0].status, "SETTLED");
  assert.equal(s.lines[1].status, "PARTIAL");
  assert.equal(s.status, "DISCREPANCY");
  const [oa, ob] = await Promise.all([Order.findById(a._id).lean(), Order.findById(b._id).lean()]);
  assert.equal(oa.settlement.status, "SETTLED");
  assert.equal(oa.payment.collected, a.financials.total, "remitted cash recorded as collected");
  assert.equal(dims.dimensionsOf(oa).settlement, "SETTLED");
  assert.equal(ob.settlement.status, "PARTIAL");
  await assert.rejects(settlements.create({ agency: "NOEST Express", amount: 1, lines: [{ orderId: String(a._id) }] }, user), /already settled/);
  // The rest arrives later.
  const rest = await settlements.create({ agency: "NOEST Express", amount: ob.settlement.expected - 500, lines: [{ orderId: String(b._id) }] }, user);
  assert.equal(rest.status, "BALANCED");
  assert.equal((await Order.findById(b._id).lean()).settlement.status, "SETTLED");
  const report = await require("../src/services/ecommerce/analytics.service").report({}, user);
  assert.equal(report.finance.agencyRemitted, a.financials.total - 400 + b.financials.total - 400);
  assert.equal(report.finance.grossProfit, null, "no profit without cost prices");
  const noFinance = { uid: user.uid, role: "admin", permissions: ["ecommerce.view"] };
  await assert.rejects(settlements.pending({}, noFinance), /Finance permission/);
});

test("inventory adjustments refuse negative stock, record the actor and support stock counts", async () => {
  await Product.updateOne({ _id: product._id, "commerce.variants.id": variant() }, { $set: { "commerce.variants.$.quantity": 10 } });
  const run = (a) => require("../src/services/ecommerce/transaction")((session) => inventory.adjust(a, user, session));
  await assert.rejects(run({ productId: product._id, variantId: variant(), value: -11, code: "CORRECTION" }), /below zero/);
  assert.equal(await run({ productId: product._id, variantId: variant(), value: -2, code: "DAMAGED", bucket: "damaged" }), -2);
  assert.equal(await run({ productId: product._id, variantId: variant(), mode: "set", value: 20, code: "COUNT" }), 12);
  assert.equal(await stockOf(), 20);
  const last = await StockMovement.findOne({ productId: product._id, kind: "ADJUST" }).sort({ at: -1, _id: -1 }).lean();
  assert.equal(String(last.actor), String(user.uid));
  assert.equal(last.code, "COUNT");
  const o = await move(await create("0550100111", { quantity: 3 }), "CONFIRMED");
  const view = await inventory.overview({ productId: product._id }, { lowStock: 5 });
  assert.equal(view.rows[0].available, 17);
  assert.equal(view.rows[0].reserved, 3);
  assert.equal(view.rows[0].physical, 20);
  assert.ok(o);
});

test("store discounts: best automatic offer, codes, free shipping, usage limits and conflicts", async () => {
  await ops.Discount.create({ title: "5%", method: "AUTOMATIC", type: "PERCENTAGE", value: 5 });
  await ops.Discount.create({ title: "Bigger", method: "AUTOMATIC", type: "FIXED", value: 300, minQuantity: 2 });
  await ops.Discount.create({ title: "Ship", method: "AUTOMATIC", type: "FREE_SHIPPING", minSubtotal: 1500 });
  await ops.Discount.create({ title: "Code", method: "CODE", code: "VIP20", type: "PERCENTAGE", value: 20, usageLimit: 1 });
  const quote = (items, discountCode, by) => pricing.calculate({ items, delivery: { wilayaCode: "16", communeCode: "01", deliveryType: "home", address: "12 Rue Test" }, ...(discountCode ? { discountCode } : {}) }, by);
  const one = [{ productId: String(product._id), variantId: variant(), quantity: 1 }];
  const two = [{ productId: String(product._id), variantId: variant(), quantity: 2 }];
  let q = await quote(one);
  assert.equal(q.financials.orderDiscount, 50);
  assert.equal(q.financials.shippingFee, 400, "free shipping needs 1500");
  q = await quote(two);
  assert.equal(q.financials.orderDiscount, 300, "best automatic order discount wins");
  assert.equal(q.financials.shippingFee, 0);
  assert.equal(q.financials.total, 2000 - 300);
  assert.equal(q.financials.discounts.length, 2);
  q = await quote(two, "vip20");
  assert.equal(q.financials.orderDiscount, 400, "a valid code replaces automatic order discounts");
  assert.equal((await quote(two, "NOPE")).discountError, "DISCOUNT_CODE_INVALID");
  // Public and staff orders apply the same rules; usage is counted.
  const order = await create("0550100121", { quantity: 2, discountCode: "VIP20" });
  assert.equal(order.financials.discount, 400);
  assert.equal((await ops.Discount.findOne({ code: "VIP20" }).lean()).usageCount, 1);
  assert.equal((await quote(two, "VIP20")).discountError, "DISCOUNT_CODE_INVALID", "limit reached");
  const conflict = await require("../src/services/ecommerce/discounts.service").findConflict({ method: "AUTOMATIC", type: "PERCENTAGE", appliesTo: "ALL", minQuantity: 0, minSubtotal: 0 });
  assert.equal(conflict?.title, "5%");
  // Cost prices never reach the public quote.
  await ops.InventoryItem.updateOne({ productId: product._id, variantId: variant() }, { $set: { costPrice: 600 } }, { upsert: true });
  const internal = await quote(one);
  assert.equal(internal.items[0].unitCost, 600);
  assert.equal(pricing.publicQuote(internal).items[0].unitCost, undefined);
});

test("HTTP: returns need their permission, drafts never reserve stock, abandoned checkouts are recovered", async (t) => {
  const limited = await User.create({ fullName: "Limited", email: `l${key().slice(0, 5)}@example.test`, password: "x", role: "admin", permissions: ["ecommerce.view", "ecommerce.viewAll", "ecommerce.create"] });
  t.mock.method(TokenServices.prototype, "verify", async function () {
    return String(this.token) === String(limited._id)
      ? { uid: this.token, role: "admin", type: "access", permissions: limited.permissions }
      : { uid: this.token, role: "super_admin", type: "access" };
  });
  const admin = cookieFor(user.uid);
  const o = await delivered("0550100131");
  await request(app).post(`/ecommerce/orders/${o._id}/returns`).set("Cookie", cookieFor(limited._id)).set("X-CSRF-Token", "ops-test")
    .send({ type: "RETURN", reason: "DAMAGED", lines: [{ productId: String(product._id), variantId: variant(), quantity: 1 }] }).expect(403);
  await request(app).post(`/ecommerce/orders/${o._id}/returns`).set("Cookie", admin).set("X-CSRF-Token", "ops-test")
    .send({ type: "RETURN", reason: "DAMAGED", lines: [{ productId: String(product._id), variantId: variant(), quantity: 1 }] }).expect(201);

  const stockBefore = await stockOf();
  const draft = (await request(app).post("/ecommerce/drafts").set("Cookie", admin).set("X-CSRF-Token", "ops-test")
    .send({ customer: { name: "Draft Client", phone: "0550 10 01 41" }, items: [{ productId: String(product._id), variantId: variant(), quantity: 2 }], delivery: { wilayaCode: "16", communeCode: "01", deliveryType: "home", address: "5 Rue Draft" } }).expect(201)).body.data;
  assert.equal(draft.number.startsWith("D-"), true);
  assert.equal(draft.estimate.total, 2400);
  assert.equal(await stockOf(), stockBefore, "drafts do not reserve stock");
  assert.equal(await Order.countDocuments({ "customer.phone": "+213550100141" }), 0, "drafts are not orders");
  const converted = (await request(app).post(`/ecommerce/drafts/${draft._id}/convert`).set("Cookie", admin).set("X-CSRF-Token", "ops-test").send({}).expect(201)).body.data;
  assert.equal(converted.commercialStatus, "NEW");
  assert.equal(String(converted.draftId), String(draft._id));
  const again = (await request(app).post(`/ecommerce/drafts/${draft._id}/convert`).set("Cookie", admin).set("X-CSRF-Token", "ops-test").send({}).expect(200)).body.data;
  assert.equal(String(again._id), String(converted._id), "converting twice returns the same order");

  // Abandoned checkout: anonymous visitors (invalid phone) are not stored.
  const token = `tok-${key()}`;
  await request(app).post("/ecommerce/checkout/session").send({ token, phone: "123", items: [{ productId: String(product._id), variantId: variant(), quantity: 1 }] }).expect(200);
  assert.equal(await ops.CheckoutSession.countDocuments(), 0);
  await request(app).post("/ecommerce/checkout/session").send({ token, phone: "0550100151", name: "Visitor", items: [{ productId: String(product._id), variantId: variant(), quantity: 1 }] }).expect(200);
  assert.equal(await ops.CheckoutSession.countDocuments({ status: "OPEN" }), 1);
  await create("0550100151");
  assert.equal((await ops.CheckoutSession.findOne({ token }).lean()).status, "RECOVERED");

  // Bulk delivery updates and saved views.
  const shipped = await act(await move(await create("0550100161"), "CONFIRMED", "PREPARING", "READY_TO_SHIP"), "shipment", { agency: "NOEST Express", trackingNumber: "T-161" });
  const bulk = (await request(app).post("/ecommerce/orders/bulk/action").set("Cookie", admin).set("X-CSRF-Token", "ops-test")
    .send({ action: "delivery", deliveryStatus: "OUT_FOR_DELIVERY", orders: [{ id: String(shipped._id), revision: shipped.revision, requestId: key() }] }).expect(200)).body.data;
  assert.equal(bulk[0].status, "applied");
  assert.equal(bulk[0].order.commercialStatus, "OUT_FOR_DELIVERY");
  const view = (await request(app).post("/ecommerce/saved-views").set("Cookie", admin).set("X-CSRF-Token", "ops-test").send({ name: "Algiers ready", query: "commercialStatus=READY_TO_SHIP&wilaya=16" }).expect(201)).body.data;
  const views = (await request(app).get("/ecommerce/saved-views").set("Cookie", admin).expect(200)).body.data;
  assert.equal(views[0].name, view.name);
  const segments = (await request(app).get("/ecommerce/customer-segments").set("Cookie", admin).expect(200)).body.data;
  assert.ok(segments.new >= 1);
  const tasks = (await request(app).get("/ecommerce/action-center").set("Cookie", admin).expect(200)).body.data;
  assert.ok(tasks.some((task) => task.key === "returnRequests"));
  assert.ok(tasks.every((task) => task.count > 0 && task.to));
});

test("action center lists actionable work in priority order", async () => {
  await create("0550100171");
  let failed = await move(await create("0550100172"), "CONFIRMED", "PREPARING", "READY_TO_SHIP");
  failed = await act(failed, "shipment", { agency: "NOEST Express", trackingNumber: "T-172" });
  await act(failed, "delivery", { deliveryStatus: "FAILED" });
  const tasks = await actionCenter.tasks(user);
  assert.equal(tasks[0].key, "failedDeliveries", "critical first");
  assert.ok(tasks.find((t) => t.key === "awaitingConfirmation").count === 1);
});

test("operational settings merge with defaults and use revisions", async () => {
  const settings = require("../src/services/ecommerce/settings.service");
  const saved = await settings.updateOperations({ thresholds: { lowStock: 9 }, automation: { autoAssign: true, assignees: [String(user.uid)] } }, 0, user);
  assert.equal(saved.operations.thresholds.lowStock, 9);
  assert.equal(saved.operations.thresholds.retryHours, 3, "defaults kept");
  await assert.rejects(settings.updateOperations({ thresholds: { lowStock: 1 } }, 0, user), /Settings changed/);
  // Public orders are assigned in turn to the chosen agents.
  const input = { items: [{ productId: String(product._id), variantId: variant(), quantity: 1 }], delivery: { wilayaCode: "16", communeCode: "01", deliveryType: "home", address: "12 Rue Test" } };
  const quote = await pricing.calculate(input);
  const publicOrder = await orders.create({ ...input, customer: { name: "Web", phone: "0550100181" }, expectedQuote: quote.quoteFingerprint }, key(), undefined);
  assert.equal(String(publicOrder.assignment), String(user.uid));
  assert.deepEqual(migration.permissionChanges({ role: "admin", permissions: ["ecommerce.ship", "products.manage"] }), ["ecommerce.returns", "ecommerce.discounts"]);
  assert.equal(migration.permissionChanges({ role: "super_admin", permissions: [] }), null);
});

test("when inspection is not required, returned parcels go straight back to stock", async () => {
  const settings = require("../src/services/ecommerce/settings.service");
  await settings.updateOperations({ orders: { inspectionRequired: false } }, 0, user);
  let o = await move(await create("0550100191", { quantity: 2 }), "CONFIRMED", "PREPARING", "READY_TO_SHIP");
  o = await act(o, "shipment", { agency: "NOEST Express", trackingNumber: "T-191" });
  o = await act(o, "delivery", { deliveryStatus: "RETURNING", reason: "Refused" });
  const before = await stockOf();
  o = await act(o, "delivery", { deliveryStatus: "RETURNED" });
  assert.equal(await stockOf(), before + 2);
  assert.equal(o.inventoryState, "RESTOCKED");
  assert.equal(o.dimensions.return, "COMPLETED");
});


test("confirmation preserves every prior outcome and is idempotent after unsuccessful calls", async () => {
  for (const outcomes of [[], ["NO_ANSWER"], ["FOLLOW_UP"], ["POSTPONED"], ["INVALID_PHONE"], ["NO_ANSWER", "POSTPONED", "FOLLOW_UP"]]) {
    let order = await create();
    for (const outcome of outcomes) {
      order = await act(order, "confirmation", { outcome, ...(outcome === "POSTPONED" ? { followUpAt: new Date(Date.now() + 3600000) } : {}) });
    }
    const input = { revision: order.revision, requestId: key(), action: "transition", target: "CONFIRMED" };
    const [first, second] = await Promise.all([orders.act(order._id, input, user), orders.act(order._id, input, user)]);
    assert.equal(first.commercialStatus, "CONFIRMED");
    assert.equal(second.revision, first.revision);
    const persisted = await Order.findById(order._id).lean();
    assert.deepEqual(persisted.confirmation.attempts.map(attempt => attempt.outcome), outcomes);
    assert.equal(persisted.events.filter(event => event.kind === "transition" && event.data.target === "CONFIRMED").length, 1);
    assert.equal(persisted.confirmation.status, "CONFIRMED");
    assert.equal(persisted.payment.paid, 0);
    assert.equal(persisted.fulfillment.stage, "CONFIRMED");
    assert.equal(persisted.shipment.shippedAt, undefined);
  }
});


test("legacy missing variants fail confirmation with a meaningful conflict and no partial update", async () => {
  let order = await create();
  order = await act(order, "confirmation", { outcome: "NO_ANSWER" });
  const original = await Product.findById(product._id).lean();
  try {
    await Product.updateOne({ _id: product._id }, { $unset: { "commerce.variants": 1 } });
    await assert.rejects(act(order, "transition", { target: "CONFIRMED" }), error =>
      error.statusCode === 409 && error.message === "Product or variant is no longer available");
    const persisted = await Order.findById(order._id).lean();
    assert.equal(persisted.commercialStatus, "NEW");
    assert.equal(persisted.revision, order.revision);
    assert.equal(persisted.confirmation.attempts.length, 1);
    assert.equal(persisted.confirmation.status, "NO_ANSWER");
  } finally {
    await Product.updateOne({ _id: product._id }, { $set: { "commerce.variants": original.commerce.variants } });
  }
});

test("customer refusal records history and permits a reasoned cancellation without payment or shipping", async () => {
  let order = await create();
  order = await act(order, "confirmation", { outcome: "REFUSED", note: "Customer refused" });
  assert.equal(order.commercialStatus, "NEW");
  assert.equal(order.confirmation.attempts[0].outcome, "REFUSED");
  order = await act(order, "transition", { target: "CANCELLED", reason: "Customer refused" });
  assert.equal(order.commercialStatus, "CANCELLED");
  assert.equal(order.confirmation.attempts.length, 1);
  assert.equal(order.payment.paid, 0);
  assert.equal(order.shipment.shippedAt, undefined);
});


test("auto-next skips confirmed and held orders and returns null at the end of the eligible queue", async () => {
  const current = await create();
  const confirmed = await move(await create(), "CONFIRMED");
  const held = await act(await create(), "hold", { reason: "Review" });
  const eligible = await create();
  for (const [index, order] of [current, confirmed, held, eligible].entries()) {
    await Order.updateOne({ _id: order._id }, { $set: { createdAt: new Date(2026, 0, 1, 0, index) } }, { timestamps: false });
  }
  const query = { sort: "oldest", confirmationOnly: "true" };
  assert.equal(String((await orders.next(current._id, query, user)).id), String(eligible._id));
  assert.equal(await orders.next(eligible._id, query, user), null);
});
