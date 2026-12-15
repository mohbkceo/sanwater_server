const Order = require("../../models/ecommerceOrder.model");
const { round } = require("./domain");
const { filters } = require("./order.service");
function summarize(orders) {
  const days = new Map();
  const daily = new Map();
  let missingDates = 0;
  for (const order of orders) {
    const date = order.createdAt && new Date(order.createdAt);
    if (!date || Number.isNaN(date.getTime())) { missingDates++; continue; }
    const key = date.toISOString().slice(0,10);
    days.set(key,(days.get(key)||0)+1);
    const day = daily.get(key) || { date: key, orders: 0, orderValue: 0, delivered: 0 };
    day.orders++;
    if (order.commercialStatus !== "CANCELLED") day.orderValue = round(day.orderValue + (order.financials?.total || 0));
    if (order.commercialStatus === "DELIVERED") day.delivered++;
    daily.set(key, day);
  }
  const count = (status) =>
    orders.filter((o) => o.commercialStatus === status).length;
  const confirmed = orders.filter((o) => o.confirmation?.confirmedAt);
  const delivered = orders.filter((o) => o.commercialStatus === "DELIVERED");
  const returned = count("RETURNED");
  const sum = (rows, get) => round(rows.reduce((s, row) => s + get(row), 0));
  const received = (o) =>
    round(o.payment.paid + o.payment.collected - o.payment.refunded);
  const realized = (o) =>
    o.commercialStatus === "DELIVERED"
      ? Math.max(
          0,
          o.financials.subtotal - o.financials.discount - o.payment.refunded,
        )
      : 0;
  const SHIPPED_ANY = ["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "FAILED_DELIVERY", "RETURNING", "RETURNED"];
  // Per-group funnel: real delivered results, not just order volume.
  const group = (key, rows = orders) => {
    const map = new Map();
    for (const o of rows) {
      const id = key(o) || "unknown",
        old = map.get(id) || { name: id, orders: 0, revenue: 0, confirmed: 0, delivered: 0, returned: 0, cancelled: 0, shipped: 0, orderValue: 0 };
      old.orders++;
      old.revenue = round(old.revenue + realized(o));
      if (o.commercialStatus !== "CANCELLED") old.orderValue = round(old.orderValue + (o.financials?.total || 0));
      if (o.confirmation?.confirmedAt) old.confirmed++;
      if (o.commercialStatus === "DELIVERED") old.delivered++;
      if (["RETURNING", "RETURNED"].includes(o.commercialStatus)) old.returned++;
      if (o.commercialStatus === "CANCELLED") old.cancelled++;
      if (SHIPPED_ANY.includes(o.commercialStatus)) old.shipped++;
      map.set(id, old);
    }
    return [...map.values()]
      .map((row) => ({
        ...row,
        confirmationRate: row.orders ? round((row.confirmed / row.orders) * 100) : 0,
        deliveryRate: row.delivered + row.returned ? round((row.delivered / (row.delivered + row.returned)) * 100) : null,
        deliveredShare: row.orders ? round((row.delivered / row.orders) * 100) : 0,
      }))
      .sort((a, b) => b.revenue - a.revenue || b.orders - a.orders);
  };
  const products = new Map();
  for (const o of orders)
    for (const i of o.items) {
      const key = `${i.productId}:${i.variantId}`,
        row = products.get(key) || {
          productId: i.productId,
          variantId: i.variantId,
          name: i.name,
          sku: i.sku,
          orders: 0,
          units: 0,
          revenue: 0,
          deliveredUnits: 0,
          cancelled: 0,
          returned: 0,
        };
      row.orders++;
      row.units += i.quantity;
      if (o.commercialStatus === "DELIVERED") row.deliveredUnits += i.quantity;
      if (o.commercialStatus === "CANCELLED") row.cancelled++;
      if (["RETURNING", "RETURNED"].includes(o.commercialStatus)) row.returned++;
      const merchandise = o.financials.subtotal - o.financials.discount;
      if (o.commercialStatus === "DELIVERED")
        row.revenue = round(
          row.revenue +
            (merchandise ? (i.lineTotal * realized(o)) / merchandise : 0),
        );
      products.set(key, row);
    }
  const SHIPPED = ["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "FAILED_DELIVERY", "RETURNING", "RETURNED"];
  const live = orders.filter((o) => o.commercialStatus !== "CANCELLED");
  const deliveryDays = delivered
    .map((o) => {
      const at = (o.events || []).find((e) => e.data?.after === "DELIVERED" && e.data?.before !== "DELIVERED")?.at;
      return at && o.createdAt ? (new Date(at) - new Date(o.createdAt)) / 86400000 : null;
    })
    .filter((d) => d != null && d >= 0);
  const rate = (part, whole) => (whole ? round((part / whole) * 100) : 0);
  // ---- Finance: every amount below is a distinct quantity; order value is
  // never presented as collected money.
  const confirmedLive = orders.filter((o) => o.confirmation?.confirmedAt && o.commercialStatus !== "CANCELLED");
  const shippedRows = orders.filter((o) => SHIPPED_ANY.includes(o.commercialStatus));
  const knownShipCost = shippedRows.filter((o) => Number.isFinite(o.shipment?.cost));
  const deliveredLines = delivered.flatMap((o) => o.items || []);
  const costKnown = deliveredLines.length > 0 && deliveredLines.every((i) => Number.isFinite(i.unitCost));
  const cogs = costKnown ? round(deliveredLines.reduce((s2, i) => s2 + i.unitCost * i.quantity, 0)) : null;
  const finance = {
    totalOrderValue: sum(live, (o) => o.financials?.total || 0),
    confirmedOrderValue: sum(confirmedLive, (o) => o.financials?.total || 0),
    deliveredOrderValue: sum(delivered, (o) => o.financials?.total || 0),
    customerPayments: sum(orders, (o) => o.payment?.paid || 0),
    codCollected: sum(orders, (o) => o.payment?.collected || 0),
    agencyRemitted: sum(orders, (o) => o.settlement?.received || 0),
    outstandingSettlements: sum(orders.filter((o) => ["AWAITING", "PARTIAL", "DISCREPANCY"].includes(o.settlement?.status)), (o) => Math.max(0, (o.settlement?.expected || 0) - (o.settlement?.received || 0))),
    shippingCharged: sum(delivered, (o) => o.financials?.shippingFee || 0),
    shippingExpenses: sum(knownShipCost, (o) => o.shipment.cost),
    shippingExpenseCoverage: shippedRows.length ? round((knownShipCost.length / shippedRows.length) * 100) : null,
    returnExpenses: 0,
    refunds: sum(orders, (o) => o.payment?.refunded || 0),
    discounts: sum(live, (o) => o.financials?.discount || 0),
    netRevenue: sum(delivered, realized),
    costOfGoods: cogs,
    grossProfit: null,
  };
  // ---- Delivery by agency and destination.
  const byAgency = group((o) => o.shipment?.agency, shippedRows);
  const confirmHours = orders
    .filter((o) => o.confirmation?.confirmedAt && o.createdAt)
    .map((o) => (new Date(o.confirmation.confirmedAt) - new Date(o.createdAt)) / 3600000)
    .filter((h) => h >= 0);
  const attempts = orders.filter((o) => o.commercialStatus !== "NEW" || o.confirmation?.attempts?.length).map((o) => o.confirmation?.attempts?.length || 0);
  const confirmationStats = {
    averageHoursToConfirm: confirmHours.length ? round(confirmHours.reduce((a, b) => a + b, 0) / confirmHours.length) : null,
    averageAttempts: attempts.length ? round(attempts.reduce((a, b) => a + b, 0) / attempts.length) : null,
    outcomes: Object.entries(
      orders.flatMap((o) => o.confirmation?.attempts || []).reduce((m, a) => ({ ...m, [a.outcome]: (m[a.outcome] || 0) + 1 }), {}),
    ).map(([outcome, value]) => ({ outcome, value })),
    rejected: orders.filter((o) => o.commercialStatus === "CANCELLED" && (o.confirmation?.attempts || []).at(-1)?.outcome === "REFUSED").length,
  };
  const productsByCampaign = [];
  {
    const map = new Map();
    for (const o of orders) {
      const campaign = o.attribution?.campaign || o.campaign;
      if (!campaign) continue;
      for (const i of o.items || []) {
        const k = `${campaign}|${i.productId}`;
        const row = map.get(k) || { campaign, productId: i.productId, name: i.name, orders: 0, units: 0, delivered: 0 };
        row.orders++;
        row.units += i.quantity;
        if (o.commercialStatus === "DELIVERED") row.delivered++;
        map.set(k, row);
      }
    }
    productsByCampaign.push(...[...map.values()].sort((a, b) => b.delivered - a.delivered || b.orders - a.orders).slice(0, 50));
  }
  return {
    finance,
    byAgency,
    confirmationStats,
    productsByCampaign,
    daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
    funnel: [
      { stage: "created", value: orders.length },
      { stage: "confirmed", value: confirmed.length },
      { stage: "shipped", value: orders.filter((o) => SHIPPED.includes(o.commercialStatus)).length },
      { stage: "delivered", value: delivered.length },
    ],
    // Value of every order that was not cancelled, whatever its payment state.
    totalOrderValue: sum(live, (o) => o.financials?.total || 0),
    // Money actually recorded as received (paid + collected) less refunds.
    collectedRevenue: sum(orders, received),
    failedDeliveries: count("FAILED_DELIVERY"),
    returningOrders: count("RETURNING"),
    cancellationRate: rate(count("CANCELLED"), orders.length),
    returnRate: rate(returned + count("RETURNING"), orders.filter((o) => SHIPPED.includes(o.commercialStatus)).length),
    averageDeliveryDays: deliveryDays.length ? round(deliveryDays.reduce((a, b) => a + b, 0) / deliveryDays.length) : null,
    timeSeries: { rows:[...days].sort(([a],[b])=>a.localeCompare(b)).map(([date,value])=>({date,value})),unit:'orders',missing:missingDates?'unknown':'zero',coverage:'persisted',missingDates },
    distribution: { rows:[...new Set(orders.map(order=>order.commercialStatus))].map(label=>({label,value:orders.filter(order=>order.commercialStatus===label).length})),unit:'orders',currentState:true },
    totalOrders: orders.length,
    pendingConfirmation: count("NEW"),
    confirmedOrders: confirmed.length,
    deliveredOrders: delivered.length,
    cancelledOrders: count("CANCELLED"),
    returnedOrders: returned,
    confirmationRate: orders.length
      ? round((confirmed.length / orders.length) * 100)
      : 0,
    deliverySuccessRate:
      delivered.length + returned
        ? round((delivered.length / (delivered.length + returned)) * 100)
        : 0,
    grossSales: sum(
      confirmed.filter((o) => o.commercialStatus !== "CANCELLED"),
      (o) => o.financials.subtotal - o.financials.discount,
    ),
    netRealizedRevenue: sum(delivered, realized),
    averageOrderValue: delivered.length
      ? round(
          sum(delivered, (o) => o.financials.subtotal - o.financials.discount) /
            delivered.length,
        )
      : 0,
    outstandingCollections: sum(delivered, (o) =>
      Math.max(0, o.financials.total - received(o)),
    ),
    bySource: group((o) => o.source),
    byChannel: group((o) => o.attribution?.channel),
    byCampaign: group((o) => o.attribution?.campaign || o.campaign),
    byLandingPage: group((o) => (o.attribution?.landingPage || "").split("?")[0] || null).slice(0, 30),
    byWilaya: group((o) => o.delivery.wilayaName),
    byProduct: [...products.values()],
    definitions: {
      date: "Order createdAt in selected UTC interval; current state of that cohort",
      confirmationRate: "Ever confirmed / all orders",
      deliverySuccessRate: "Delivered / (delivered + returned)",
      revenue:
        "Current delivered merchandise less refunds capped at merchandise value. Refunds reduce merchandise first, then shipping. Returned/cancelled revenue is zero. Delivery does not imply payment.",
      totalOrderValue: "Sum of order totals (including shipping) for orders in the period that are not cancelled",
      collectedRevenue: "Paid + collected - refunded, as recorded on orders in the period",
      cancellationRate: "Cancelled / all orders",
      returnRate: "Returning or returned / orders that reached shipment",
    },
  };
}
const FIELDS =
  "commercialStatus confirmation.confirmedAt confirmation.attempts.outcome financials payment items source campaign attribution.channel attribution.campaign attribution.source attribution.landingPage delivery.wilayaName shipment.agency shipment.cost settlement customerId createdAt events.at events.data.after events.data.before";
async function period(query, user) {
  const { Return, MarketingSpend } = require("../../models/commerceOperations.model");
  const Customer = require("../../models/customer.model");
  const rows = await Order.find(filters(query, user)).select(FIELDS).lean();
  const result = summarize(rows);
  const range = {};
  if (query.from) range.$gte = new Date(query.from);
  if (query.to) range.$lte = new Date(query.to.length === 10 ? `${query.to}T23:59:59.999Z` : query.to);
  const ids = rows.map((o) => o._id);
  // Return shipping paid by the store for returns of these orders.
  const [returns] = await Return.aggregate([{ $match: { orderId: { $in: ids }, status: { $nin: ["REJECTED", "CANCELLED"] }, "shipping.paidBy": "STORE" } }, { $group: { _id: null, cost: { $sum: "$shipping.cost" }, count: { $sum: 1 } } }]);
  result.finance.returnExpenses = round(returns?.cost || 0);
  if (result.finance.costOfGoods != null && result.finance.shippingExpenseCoverage === 100)
    result.finance.grossProfit = round(result.finance.netRevenue - result.finance.costOfGoods - result.finance.shippingExpenses - result.finance.returnExpenses);
  result.definitions.grossProfit = "Net revenue − cost of delivered goods − shipping expenses − return expenses. Shown only when every delivered line has a cost price and every shipped order has its shipping cost.";
  result.definitions.netRevenue = "Delivered merchandise less refunds (excludes shipping charged).";
  result.definitions.agencyRemitted = "Amounts received from delivery agencies through settlements.";
  // New vs returning customers among the period's orders.
  const customerIds = [...new Set(rows.map((o) => String(o.customerId)).filter((id) => id !== "undefined"))];
  if (customerIds.length) {
    const firsts = await Order.aggregate([
      { $match: { customerId: { $in: rows.map((o) => o.customerId).filter(Boolean) } } },
      { $group: { _id: "$customerId", first: { $min: "$createdAt" }, orders: { $sum: 1 } } },
    ]);
    const from = range.$gte || new Date(0);
    const fresh = firsts.filter((f) => f.first >= from).length;
    result.customers = {
      total: customerIds.length,
      new: fresh,
      returning: customerIds.length - fresh,
      repeatRate: customerIds.length ? round(((customerIds.length - fresh) / customerIds.length) * 100) : 0,
      created: await Customer.countDocuments(Object.keys(range).length ? { createdAt: range } : {}),
    };
  } else result.customers = { total: 0, new: 0, returning: 0, repeatRate: 0, created: 0 };
  // Advertising spend overlapping the period, prorated by days.
  if (Object.keys(range).length) {
    const spends = await MarketingSpend.find({ from: { $lte: range.$lte || new Date() }, to: { $gte: range.$gte || new Date(0) } }).lean();
    const start = range.$gte || new Date(0);
    const end = range.$lte || new Date();
    const prorate = (s) => {
      const total = Math.max(1, (new Date(s.to) - new Date(s.from)) / 86400000 + 1);
      const overlap = Math.max(0, (Math.min(end, new Date(s.to).getTime() + 86399999) - Math.max(start, new Date(s.from))) / 86400000);
      return round((s.amount * Math.min(total, overlap)) / total);
    };
    const spendBy = (key) => {
      const map = new Map();
      for (const s of spends) {
        const k = s[key];
        if (!k) continue;
        map.set(k, round((map.get(k) || 0) + prorate(s)));
      }
      return map;
    };
    const campaigns = spendBy("campaign");
    const sources = spendBy("source");
    const attach = (rows2, map) =>
      rows2.map((r) => {
        const spend = map.get(r.name);
        return spend == null ? r : { ...r, spend, costPerOrder: r.orders ? round(spend / r.orders) : null, costPerDelivered: r.delivered ? round(spend / r.delivered) : null, roas: spend ? round(r.revenue / spend, 2) : null };
      });
    result.byCampaign = attach(result.byCampaign, campaigns);
    result.bySourceAttribution = attach(groupBy(rows, (o) => o.attribution?.source), sources);
    result.marketing = { spend: round(spends.reduce((s2, x) => s2 + prorate(x), 0)) };
    result.marketing.costPerDelivered = result.deliveredOrders ? round(result.marketing.spend / result.deliveredOrders) : null;
    result.marketing.roas = result.marketing.spend ? Math.round((result.netRealizedRevenue / result.marketing.spend) * 100) / 100 : null;
  }
  return result;
}
const COMPARED = ["totalOrders", "confirmedOrders", "deliveredOrders", "collectedRevenue", "totalOrderValue", "netRealizedRevenue", "outstandingCollections", "confirmationRate", "deliverySuccessRate", "returnRate", "cancellationRate", "averageOrderValue"];
async function report(query, user) {
  const current = await period(query, user);
  // Previous period of the same length, for comparisons.
  if (query.compare === "true" && query.from && query.to) {
    const from = new Date(query.from);
    const to = new Date(query.to.length === 10 ? `${query.to}T23:59:59.999Z` : query.to);
    const length = to - from;
    const prevTo = new Date(from.getTime() - 1);
    const prevFrom = new Date(prevTo.getTime() - length);
    const previous = summarize(await Order.find(filters({ ...query, from: prevFrom.toISOString(), to: prevTo.toISOString() }, user)).select(FIELDS).lean());
    current.previous = { from: prevFrom.toISOString().slice(0, 10), to: prevTo.toISOString().slice(0, 10), ...Object.fromEntries(COMPARED.map((k) => [k, previous[k]])) };
  }
  return current;
}
// Funnel rows grouped by any key (reuses summarize's per-group logic).
function groupBy(rows, key) {
  return summarize(rows.map((o) => ({ ...o, source: key(o) || "unknown" }))).bySource;
}
module.exports = { report, summarize, groupBy };
