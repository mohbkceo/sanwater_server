// Action Center: a prioritised list of operational work, not a report.
// Each task is a count plus the filtered list that resolves it. Tasks the
// viewer cannot act on (permissions) or that are switched off in the store's
// reminder settings are left out.
const Order = require("../../models/ecommerceOrder.model");
const { Return, CheckoutSession } = require("../../models/commerceOperations.model");
const orders = require("./order.service");
const inventory = require("./inventory.service");
const storeSettings = require("./settings.service");
const { can } = require("./domain");

const PRIORITY = { critical: 0, high: 1, normal: 2, low: 3 };

async function tasks(user) {
  const { thresholds, automation, orders: orderSettings } = await storeSettings.operations();
  const on = automation.reminders || {};
  const c = await orders.counts({}, user);
  const list = [];
  const add = (key, count, to, priority, permission, extra = {}) => {
    if (!count || (permission && !can(user, permission))) return;
    list.push({ key, count, to, priority, ...extra });
  };
  const o = (query) => ({ area: "orders", query });

  // Confirmation
  if (on.callbacks !== false) add("callbacksDue", c.followUpDue, o("view=followUpDue&sort=oldest"), "high", "ecommerce.confirm");
  if (on.overdueConfirmation !== false) add("overdueConfirmation", c.overdueConfirmation, o("view=overdueConfirmation&sort=oldest"), "high", "ecommerce.confirm", { hours: thresholds.confirmationHours });
  add("awaitingConfirmation", c.new, o("view=new&sort=oldest"), "normal", "ecommerce.confirm");
  add("retryDue", c.retryDue, o("view=retryDue&sort=oldest"), "normal", "ecommerce.confirm");
  // Fulfilment
  add("onHold", c.onHold, o("view=onHold"), "normal", "ecommerce.view");
  add("awaitingStock", c.awaitingStock, o("view=awaitingStock&sort=oldest"), "high", "ecommerce.fulfill");
  if (on.fulfillmentDelays !== false) add("fulfillmentDelay", c.fulfillmentDelay, o("view=fulfillmentDelay&sort=oldest"), "high", "ecommerce.fulfill", { days: thresholds.fulfillmentDays });
  add("toPrepare", c.byStatus?.CONFIRMED, o("commercialStatus=CONFIRMED&sort=oldest"), "normal", "ecommerce.fulfill");
  add("readyToShip", c.byStatus?.READY_TO_SHIP, { area: "shipping", query: "tab=ready" }, "normal", "ecommerce.ship");
  // Delivery
  if (on.failedDeliveries !== false) add("failedDeliveries", c.byStatus?.FAILED_DELIVERY, { area: "shipping", query: "tab=failed" }, "critical", "ecommerce.ship");
  const exceptions = await Order.countDocuments({ $and: [orders.scope(user), { issues: { $elemMatch: { status: "OPEN", type: { $in: ["LOST_SHIPMENT", "DAMAGED_SHIPMENT", "DELIVERY_DISPUTE"] } } } }] });
  add("deliveryExceptions", exceptions, o("issues=true&view=inDelivery"), "critical", "ecommerce.ship");
  const withIssues = await Order.countDocuments({ $and: [orders.scope(user), { issues: { $elemMatch: { status: "OPEN" } } }] });
  add("openIssues", withIssues, o("issues=true"), "high", "ecommerce.resolve");
  // Returns
  const byStatus = Object.fromEntries((await Return.aggregate([{ $match: { status: { $in: ["REQUESTED", "RECEIVED", "INSPECTING"] } } }, { $group: { _id: "$status", n: { $sum: 1 } } }])).map((r) => [r._id, r.n]));
  add("returnRequests", byStatus.REQUESTED, { area: "returns", query: "status=REQUESTED" }, "high", "ecommerce.returns");
  if (on.returnInspection !== false) {
    add("returnInspection", (byStatus.RECEIVED || 0) + (byStatus.INSPECTING || 0), { area: "returns", query: "status=RECEIVED,INSPECTING" }, "high", "ecommerce.returns", { days: thresholds.inspectionDays });
    // Orders returned before return records existed.
    const legacy = await Order.countDocuments({ $and: [orders.scope(user), { commercialStatus: "RETURNED", inventoryState: "CONSUMED", "returnIds.0": { $exists: false } }] });
    add("legacyInspection", legacy, o("returnStatus=RECEIVED"), "normal", "ecommerce.inventory");
  }
  add("returnsInTransit", c.byStatus?.RETURNING, { area: "shipping", query: "tab=returning" }, "low", "ecommerce.ship");
  // Money
  add("refundPending", c.refundPending, o("view=refundPending"), "high", "ecommerce.payment");
  add("collectionPending", c.paymentPending, o("view=paymentPending"), "normal", "ecommerce.payment");
  if (on.settlements !== false && can(user, "ecommerce.finance")) {
    add("settlementDue", c.settlementDue, { area: "settlements", query: "" }, "high", "ecommerce.finance", { days: thresholds.settlementDays });
    const discrepancies = await Order.countDocuments({ "settlement.status": "DISCREPANCY" });
    add("settlementDiscrepancies", discrepancies, { area: "settlements", query: "tab=discrepancies" }, "critical", "ecommerce.finance");
  }
  // Stock
  if (on.lowStock !== false && (can(user, "products.view") || can(user, "products.manage") || can(user, "ecommerce.inventory"))) {
    const stock = await inventory.overview({ limit: 1 }, thresholds);
    add("outOfStock", stock.totals.outOfStock, { area: "inventory", query: "status=OUT_OF_STOCK" }, "high", null);
    add("lowStock", stock.totals.lowStock, { area: "inventory", query: "status=LOW_STOCK" }, "normal", null);
  }
  // Recovery
  if (on.abandonedCheckouts !== false && orderSettings.abandonedCheckouts && can(user, "ecommerce.customers")) {
    const open = await CheckoutSession.countDocuments({ status: "OPEN", lastActivityAt: { $lte: new Date(Date.now() - 30 * 60000) } });
    add("abandonedCheckouts", open, { area: "abandoned", query: "" }, "low", "ecommerce.customers");
  }
  add("unassigned", c.unassigned, o("view=unassigned"), "low", "ecommerce.assign");
  return list.sort((a, b) => PRIORITY[a.priority] - PRIORITY[b.priority] || b.count - a.count);
}

module.exports = { tasks };
