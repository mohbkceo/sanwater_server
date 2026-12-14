// Admin order operations added for the redesigned administration: status tab
// counts, derived views, queue navigation, confirmation outcomes, bulk
// actions with per-order results, customer statistics and report metrics.
const { test, before, after } = require("node:test");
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
const { Counter, StockMovement } = require("../src/models/commerceSupport.model");
const domain = require("../src/services/ecommerce/domain");
const pricing = require("../src/services/ecommerce/pricing.service");
const catalog = require("../src/services/ecommerce/catalog.service");
const orders = require("../src/services/ecommerce/order.service");
const TokenServices = require("../src/services/tokenServices");

let repl, user, product, app;
const key = () => randomUUID();
const cookieFor = (id) => `access_token=${id}; csrf_token=ops-test`;

async function create(phone = "0550123456", name = "Client Test", quantity = 1) {
  const input = {
    items: [{ productId: String(product._id), variantId: product.commerce.variants[0].id, quantity }],
    delivery: { wilayaCode: "16", communeCode: "01", deliveryType: "home", address: "12 Rue Test" },
  };
  const quote = await pricing.calculate(input, user);
  return orders.create({ ...input, customer: { name, phone }, expectedQuote: quote.quoteFingerprint }, key(), user);
}
const act = (o, action, data = {}) =>
  orders.act(o._id, { revision: o.revision, requestId: key(), action, ...data }, user);
const move = async (o, ...targets) => {
  for (const target of targets)
    o = await act(o, "transition", { target, ...(["CANCELLED", "RETURNING"].includes(target) ? { reason: "Test" } : {}) });
  return o;
};

before(
  async () => {
    process.env.NODE_ENV = "production";
    process.env.PUBLIC_KEY = "test";
    repl = await MongoMemoryReplSet.create({ replSet: { count: 1 }, binary: { version: "7.0.14" } });
    await mongoose.connect(repl.getUri());
    await Promise.all([Product, Shipping, Order, Customer, User, Counter, StockMovement].map((m) => m.init()));
    const staff = await User.create({ fullName: "Ops Admin", email: "ops@example.test", password: "test-only", role: "super_admin" });
    user = { uid: staff._id, role: "super_admin", email: staff.email };
    await Shipping.create({
      _id: "noest",
      revision: 1,
      wilayas: [{
        code: "16", name: "Alger", homePrice: 300, homeEnabled: true, stopDeskEnabled: true, stopDeskPrice: 200,
        communes: [{ code: "01", name: "Centre", homeEnabled: true, stopDeskEnabled: true, offices: [{ code: "A", name: "Office A", address: "Desk", enabled: true }] }],
      }],
    });
    product = await catalog.save(null, {
      revision: 0, name: "Mitigeur", productId: `P-${key().slice(0, 6)}`, basePrice: 1000, salesMode: "ecommerce",
      commerce: { published: true, options: [], variants: domain.generateVariants([]).map((v) => ({ ...v, trackStock: true, quantity: 50 })) },
    }, user);
    app = require("../src/app");
  },
  { timeout: 180000 },
);
after(async () => {
  await mongoose.disconnect();
  if (repl) await repl.stop();
});

test("status tab counts, derived views and secondary filters share one scope", async () => {
  await Order.deleteMany({});
  const fresh = await create("0550000001", "Amine");
  const followUp = await act(await create("0550000002", "Sara"), "confirmation", {
    outcome: "POSTPONED", followUpAt: new Date(Date.now() + 3600e3).toISOString(),
  });
  const processing = await move(await create("0550000003", "Karim"), "CONFIRMED", "PREPARING");
  const delivered = await move(await create("0550000004", "Nadia"), "CONFIRMED", "PREPARING", "READY_TO_SHIP");
  await act(delivered, "shipment", { agency: "NOEST", trackingNumber: "TRK-777" })
    .then((o) => move(o, "SHIPPED", "DELIVERED"));
  await move(await create("0550000005", "Yacine"), "CANCELLED");

  const c = await orders.counts({}, user);
  assert.equal(c.all, 5);
  assert.equal(c.byStatus.NEW, 2);
  assert.equal(c.byStatus.DELIVERED, 1);
  assert.equal(c.processing, 1);
  assert.equal(c.followUp, 1);
  assert.equal(c.followUpDue, 0);
  assert.equal(c.paymentPending, 1, "delivered COD order without collection");
  assert.equal(c.unassigned, 0, "staff-created orders are assigned to their creator");

  const list = (query) => Order.countDocuments(orders.filters(query, user));
  assert.equal(await list({ commercialStatus: "NEW,PREPARING" }), 3);
  assert.equal(await list({ view: "processing" }), 1);
  assert.equal(await list({ paymentStatus: "pending" }), 1);
  assert.equal(await list({ search: "TRK-777" }), 1, "tracking numbers are searchable");
  assert.equal(await list({ search: "0550 00 00 03" }), 1, "spaced phone numbers are searchable");
  assert.equal(await list({ product: "mitig" }), 5);
  assert.equal(await list({ wilaya: "16", deliveryType: "home" }), 5);
  assert.throws(() => orders.filters({ commercialStatus: "PROCESSING" }, user), /Invalid status/);
  assert.throws(() => orders.filters({ view: "nope" }, user), /Invalid view/);
  // Secondary filters narrow counts too.
  assert.equal((await orders.counts({ search: "Sara" }, user)).all, 1);
  assert.ok(fresh && followUp && processing);
});

test("next order follows the list order and filters, then ends", async () => {
  await Order.deleteMany({});
  const a = await create("0550000011", "First");
  const b = await create("0550000012", "Second");
  const c = await create("0550000013", "Third");
  await move(b, "CONFIRMED");
  // Newest first: c -> b -> a. Filtered to NEW: c -> a.
  assert.equal(String((await orders.next(c._id, {}, user)).id), String(b._id));
  assert.equal(String((await orders.next(c._id, { commercialStatus: "NEW" }, user)).id), String(a._id));
  assert.equal(await orders.next(a._id, {}, user), null);
  assert.equal(String((await orders.next(a._id, { sort: "oldest" }, user)).id), String(b._id));
});

test("confirmation outcomes are recorded without changing the commercial status", async () => {
  await Order.deleteMany({});
  let o = await create("0550000021", "Outcome");
  for (const outcome of ["NO_ANSWER", "INVALID_PHONE", "FOLLOW_UP", "REFUSED"]) o = await act(o, "confirmation", { outcome });
  assert.equal(o.commercialStatus, "NEW");
  assert.deepEqual(o.confirmation.attempts.map((a) => a.outcome), ["NO_ANSWER", "INVALID_PHONE", "FOLLOW_UP", "REFUSED"]);
  await assert.rejects(act(o, "confirmation", { outcome: "POSTPONED" }), /Follow-up date required/);
  await assert.rejects(act(o, "confirmation", { outcome: "MAYBE" }), /Confirmation outcome required/);
});

test("bulk actions report applied, skipped and failed orders and require reasons", async (t) => {
  t.mock.method(TokenServices.prototype, "verify", async function () {
    return { uid: this.token, role: "super_admin", type: "access" };
  });
  await Order.deleteMany({});
  const fresh = await create("0550000031", "Bulk A");
  const confirmed = await move(await create("0550000032", "Bulk B"), "CONFIRMED");
  const cookie = cookieFor(user.uid);
  const post = (body, status = 200) => request(app).post("/ecommerce/orders/bulk/action")
    .set("Cookie", cookie).set("X-CSRF-Token", "ops-test").send(body).expect(status);
  const refs = [fresh, confirmed].map((o) => ({ id: String(o._id), revision: o.revision, requestId: key() }));

  // Backward compatible: no action means transition.
  const res = (await post({ target: "CONFIRMED", orders: refs })).body.data;
  assert.deepEqual(res.map((r) => r.status), ["applied", "skipped"]);
  assert.equal(res[0].order.commercialStatus, "CONFIRMED");
  assert.equal(res[0].order.inventoryState, "RESERVED", "bulk confirm still reserves stock");

  await post({ target: "CANCELLED", orders: refs }, 422);
  const latest = await Order.find({ _id: { $in: refs.map((r) => r.id) } }).lean();
  const cancel = (await post({
    target: "CANCELLED", reason: "Duplicate",
    orders: latest.map((o) => ({ id: String(o._id), revision: o.revision, requestId: key() })),
  })).body.data;
  assert.deepEqual(cancel.map((r) => r.status), ["applied", "applied"]);
  assert.ok(cancel.every((r) => r.order.inventoryState === "RELEASED"));

  const other = await User.create({ fullName: "Agent", email: "agent@example.test", password: "x", role: "admin", permissions: ["ecommerce.view"] });
  const target = await create("0550000033", "Assign me");
  const assigned = (await post({
    action: "assign", assignment: String(other._id),
    orders: [{ id: String(target._id), revision: target.revision, requestId: key() }],
  })).body.data;
  assert.equal(assigned[0].status, "applied");
  assert.equal(String(assigned[0].order.assignment), String(other._id));
  const counts = (await request(app).get("/ecommerce/orders/counts").set("Cookie", cookie).expect(200)).body.data;
  assert.equal(counts.byStatus.CANCELLED, 2);
  const nextOrder = (await request(app).get(`/ecommerce/orders/${target._id}/next`).set("Cookie", cookie).expect(200)).body.data;
  assert.ok(nextOrder === null || nextOrder.id);
});

test("scoped staff see counts only for their own orders", async (t) => {
  t.mock.method(TokenServices.prototype, "verify", async function () {
    return { uid: this.token, role: "admin", type: "access" };
  });
  await Order.deleteMany({});
  const agent = await User.create({ fullName: "Scoped", email: "scoped@example.test", password: "x", role: "admin", permissions: ["ecommerce.view", "ecommerce.customers"] });
  const mine = await create("0550000041", "Mine");
  await create("0550000042", "Not mine");
  await orders.act(mine._id, { revision: mine.revision, requestId: key(), action: "assign", assignment: String(agent._id) }, user);
  const cookie = cookieFor(agent._id);
  const counts = (await request(app).get("/ecommerce/orders/counts").set("Cookie", cookie).expect(200)).body.data;
  assert.equal(counts.all, 1);
  assert.equal(counts.mine, 1);
  const customers = (await request(app).get("/ecommerce/customers").set("Cookie", cookie).expect(200)).body.data;
  assert.equal(customers.count, 1);
  assert.equal(customers.customers[0].stats.orderCount, 1);
  assert.equal(customers.customers[0].history, undefined, "customer edit history stays out of the list");
});

test("customer list searches by name or phone digits and reports order statistics", async (t) => {
  t.mock.method(TokenServices.prototype, "verify", async function () {
    return { uid: this.token, role: "super_admin", type: "access" };
  });
  await Order.deleteMany({});
  await Customer.deleteMany({});
  const one = await create("0661223344", "Lina Haddad", 2);
  await create("0661223344", "Lina Haddad");
  await move(one, "CANCELLED");
  await create("0770998877", "Omar Benali");
  const cookie = cookieFor(user.uid);
  const get = (query) => request(app).get("/ecommerce/customers").query(query).set("Cookie", cookie).expect(200).then((r) => r.body.data);
  const byName = await get({ search: "lina" });
  assert.equal(byName.count, 1);
  assert.equal(byName.customers[0].stats.orderCount, 2);
  assert.equal(byName.customers[0].stats.cancelled, 1);
  assert.ok(byName.customers[0].stats.orderValue > 0);
  assert.ok(byName.customers[0].stats.lastOrderAt);
  assert.equal((await get({ search: "0770 99" })).customers[0].name, "Omar Benali");
  assert.equal((await get({ phone: "0770998877" })).count, 1, "exact phone lookup used by order creation still works");
  const detail = (await request(app).get(`/ecommerce/customers/${byName.customers[0]._id}`).set("Cookie", cookie).expect(200)).body.data;
  assert.equal(detail.stats.orderCount, 2);
  assert.equal(detail.stats.cancelled, 1);
});

test("report separates order value from collected revenue and exposes the funnel", async () => {
  await Order.deleteMany({});
  let delivered = await move(await create("0550000051", "Paid"), "CONFIRMED", "PREPARING", "READY_TO_SHIP");
  delivered = await act(delivered, "shipment", { agency: "NOEST", trackingNumber: "T-1" });
  delivered = await move(delivered, "SHIPPED", "DELIVERED");
  await act(delivered, "payment", { amount: delivered.financials.total, paymentKind: "collected" });
  const pending = await move(await create("0550000052", "Pending"), "CONFIRMED");
  await move(await create("0550000053", "Cancelled"), "CANCELLED");
  const report = await require("../src/services/ecommerce/analytics.service").report({}, user);
  assert.equal(report.totalOrders, 3);
  assert.equal(report.totalOrderValue, delivered.financials.total + pending.financials.total);
  assert.equal(report.collectedRevenue, delivered.financials.total);
  assert.deepEqual(report.funnel.map((f) => f.value), [3, 2, 1, 1]);
  assert.equal(report.cancellationRate, 33.33);
  assert.equal(report.returnRate, 0);
  assert.ok(report.averageDeliveryDays >= 0);
  assert.equal(report.daily.reduce((n, d) => n + d.orders, 0), 3);
  assert.equal(report.byProduct[0].deliveredUnits, 1);
  assert.equal(report.byProduct[0].cancelled, 1);
});
