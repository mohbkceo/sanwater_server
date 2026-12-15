// Operations V2 endpoints, mounted inside the authenticated part of
// ecommerce.routes.js: confirmation queue, action center, returns and
// exchanges, shipping (bulk registration, manifests), COD settlements,
// inventory, discounts, draft orders, abandoned checkouts, saved views,
// advertising spend and operational settings.
//
// Every write is authorised here on the server, whatever the interface shows.
const router = require("express").Router();
const mongoose = require("mongoose");
const Joi = require("joi");
const { randomUUID } = require("node:crypto");
const { authorize } = require("../middlewares");
const Order = require("../models/ecommerceOrder.model");
const Customer = require("../models/customer.model");
const Product = require("../models/product.model");
const {
  Discount, DraftOrder, CheckoutSession, SavedView, MarketingSpend, Manifest, InventoryItem,
} = require("../models/commerceOperations.model");
const { Counter } = require("../models/commerceSupport.model");
const validators = require("../middlewares/validators/schemas/ecommerceValidator");
const domain = require("../services/ecommerce/domain");
const orders = require("../services/ecommerce/order.service");
const pricing = require("../services/ecommerce/pricing.service");
const returns = require("../services/ecommerce/returns.service");
const settlements = require("../services/ecommerce/settlement.service");
const inventory = require("../services/ecommerce/inventory.service");
const discounts = require("../services/ecommerce/discounts.service");
const actionCenter = require("../services/ecommerce/actionCenter.service");
const storeSettings = require("../services/ecommerce/settings.service");
const transaction = require("../services/ecommerce/transaction");
const { logActivity } = require("../utils/logger");

const handle = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const send = (res, data, status = 200) => res.status(status).json({ success: true, data });
const permission = (name) => authorize(Array.isArray(name) ? name.map((n) => (n.includes(".") ? n : `ecommerce.${n}`)) : `ecommerce.${name}`);
const parse = validators.parse;
const id = validators.id;
const validId = (value) => {
  domain.assert(mongoose.isValidObjectId(value), "Invalid identifier", 400);
  return value;
};
const pagination = (q) => ({
  page: Math.min(1e6, Math.max(1, Math.floor(Number(q.page) || 1))),
  limit: Math.min(100, Math.max(1, Math.floor(Number(q.limit) || 25))),
});
const money = Joi.number().min(0).max(1e10).precision(2);
const text = (max = 150) => Joi.string().trim().max(max);

// ------------------------------------------------------------ Action center
router.get("/action-center", permission("view"), handle(async (req, res) => send(res, await actionCenter.tasks(req.user))));

// ------------------------------------------------------ Confirmation queue
router.get(
  "/confirmation/next",
  permission("confirm"),
  handle(async (req, res) => {
    const skip = String(req.query.skip || "").split(",").filter(Boolean).slice(0, 50);
    send(res, await orders.confirmationQueue(req.user, { mine: req.query.mine === "true", skip }));
  }),
);
router.get("/confirmation/stats", permission("confirm"), handle(async (req, res) => send(res, await orders.confirmationStats(req.user))));
router.post(
  "/orders/:id/claim",
  permission("confirm"),
  handle(async (req, res) => {
    await orders.releaseClaim(validId(req.params.id), req.user);
    send(res, { released: true });
  }),
);

// ----------------------------------------------------------------- Returns
const returnLines = Joi.array().max(50).items(Joi.object({ productId: id.required(), variantId: text(100).required(), quantity: Joi.number().integer().min(0).max(1000).required() }));
const returnShipping = Joi.object({ agency: text(150).allow(""), trackingNumber: text(150).allow(""), cost: money, paidBy: Joi.string().valid("STORE", "CUSTOMER", "AGENCY") });
router.get("/returns", permission("view"), handle(async (req, res) => send(res, await returns.list(req.query, req.user))));
router.get("/returns/:id", permission("view"), handle(async (req, res) => send(res, await returns.get(validId(req.params.id), req.user))));
router.post(
  "/orders/:id/returns",
  permission("returns"),
  handle(async (req, res) => {
    const input = parse(
      Joi.object({
        type: Joi.string().valid("RETURN", "EXCHANGE").required(),
        reason: Joi.string().valid("CHANGED_MIND", "DAMAGED", "DEFECTIVE", "WRONG_ITEM", "NOT_AS_DESCRIBED", "SIZE_OR_FIT", "LATE_DELIVERY", "OTHER").required(),
        reasonNote: text(2000).allow(""),
        lines: returnLines.min(1).required(),
        refundRequested: money,
        shipping: returnShipping,
        attachments: Joi.array().max(10).items(Joi.object({ url: Joi.string().uri({ scheme: ["https"] }).max(2000).required(), name: text(200).allow("") })),
        approve: Joi.boolean(),
        exchangeItems: Joi.array().max(20).items(Joi.object({ productId: id.required(), variantId: text(100).required(), quantity: Joi.number().integer().min(1).max(1000).required(), unitPrice: money })),
        waiveShipping: Joi.boolean(),
      }),
      req.body,
    );
    send(res, await returns.create(validId(req.params.id), input, req.user), 201);
  }),
);
router.post(
  "/returns/:id/actions",
  permission("returns"),
  handle(async (req, res) => {
    const input = parse(
      Joi.object({
        revision: Joi.number().integer().min(0).required(),
        action: Joi.string().valid("approve", "reject", "ship", "receive", "startInspection", "inspect", "cancel").required(),
        note: text(2000).allow(""),
        refundApproved: money,
        returnCost: money,
        shipping: returnShipping,
        result: Joi.string().valid("ACCEPTED", "PARTIAL", "REJECTED"),
        lines: Joi.array().max(50).items(Joi.object({
          productId: id.required(),
          variantId: text(100).required(),
          condition: Joi.string().valid("UNKNOWN", "NEW", "GOOD", "OPENED", "DAMAGED", "DEFECTIVE", "WRONG_ITEM", "MISSING"),
          decision: Joi.string().valid("RESTOCK", "QUARANTINE", "DAMAGED", "DISCARD").required(),
        })),
      }),
      req.body,
    );
    send(res, await returns.act(validId(req.params.id), input, req.user));
  }),
);
router.post(
  "/returns/:id/replacement",
  permission(["returns", "create"]),
  handle(async (req, res) => {
    const input = parse(Joi.object({ items: Joi.array().min(1).max(20).items(Joi.object({ productId: id.required(), variantId: text(100).required(), quantity: Joi.number().integer().min(1).max(1000).required(), unitPrice: money })).required(), waiveShipping: Joi.boolean() }), req.body);
    send(res, await returns.createReplacement(validId(req.params.id), input, req.user), 201);
  }),
);

// ---------------------------------------------------------------- Shipping
// Register several shipments at once (and optionally mark them shipped).
router.post(
  "/shipping/bulk",
  permission("ship"),
  handle(async (req, res) => {
    const body = parse(
      Joi.object({
        orders: Joi.array().min(1).max(100).items(Joi.object({
          id: id.required(),
          revision: Joi.number().integer().min(0).required(),
          agency: text(150).required(),
          trackingNumber: text(150).required(),
          shippingCost: money.allow(null),
        })).required(),
        ship: Joi.boolean().default(false),
      }),
      req.body,
    );
    const results = [];
    for (const o of body.orders) {
      try {
        let order = await orders.act(o.id, { revision: o.revision, requestId: randomUUID(), action: "shipment", agency: o.agency, trackingNumber: o.trackingNumber, ...(o.shippingCost != null ? { shippingCost: o.shippingCost } : {}) }, req.user);
        if (body.ship && order.availableActions.includes("SHIPPED"))
          order = await orders.act(o.id, { revision: order.revision, requestId: randomUUID(), action: "transition", target: "SHIPPED" }, req.user);
        results.push({ id: o.id, status: "applied", order: { _id: order._id, orderNumber: order.orderNumber, revision: order.revision, commercialStatus: order.commercialStatus } });
      } catch (error) {
        const code = error.statusCode || error.status;
        results.push({ id: o.id, status: [403, 409, 422].includes(code) ? "skipped" : "failed", error: error.message });
      }
    }
    send(res, results);
  }),
);
async function manifestNumber() {
  const year = new Date().getUTCFullYear();
  const counter = await Counter.findOneAndUpdate({ _id: `manifests-${year}` }, { $inc: { value: 1 } }, { upsert: true, new: true });
  return `M-${year}-${String(counter.value).padStart(5, "0")}`;
}
router.post(
  "/manifests",
  permission("ship"),
  handle(async (req, res) => {
    const input = parse(Joi.object({ agency: text(150).required(), orderIds: Joi.array().min(1).max(500).items(id).required(), note: text(1000).allow("") }), req.body);
    const rows = await Order.find({ $and: [orders.scope(req.user), { _id: { $in: input.orderIds } }] }).select("commercialStatus shipment orderNumber").lean();
    domain.assert(rows.length === input.orderIds.length, "Some orders are outside your scope", 404);
    domain.assert(rows.every((o) => o.shipment?.trackingNumber && ["READY_TO_SHIP", "SHIPPED"].includes(o.commercialStatus)), "Every order needs a tracking number and must be ready to ship or shipped", 409);
    const manifest = await Manifest.create({ number: await manifestNumber(), agency: input.agency, orderIds: input.orderIds, note: input.note, createdBy: req.user.uid });
    await Order.updateMany({ _id: { $in: input.orderIds } }, { $set: { "shipment.manifestId": manifest._id } });
    await logActivity(req, "CREATE", "CommerceManifest", String(manifest._id), { summary: `Created delivery manifest ${manifest.number} (${rows.length} orders, ${input.agency})`, entity: { id: String(manifest._id), name: manifest.number } });
    send(res, manifest.toObject(), 201);
  }),
);
router.get(
  "/manifests",
  permission("view"),
  handle(async (req, res) => {
    const { page, limit } = pagination(req.query);
    const [rows, count] = await Promise.all([Manifest.find().sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), Manifest.countDocuments()]);
    send(res, { manifests: rows, count, page, limit });
  }),
);
router.get(
  "/manifests/:id",
  permission("view"),
  handle(async (req, res) => {
    const manifest = await Manifest.findById(validId(req.params.id)).lean();
    domain.assert(manifest, "Manifest not found", 404);
    const rows = await Order.find({ $and: [orders.scope(req.user), { _id: { $in: manifest.orderIds } }] })
      .select("orderNumber customer delivery financials payment shipment items.name items.quantity commercialStatus")
      .lean();
    send(res, { ...manifest, orders: rows });
  }),
);

// ------------------------------------------------------------- Settlements
router.get("/settlements", permission("finance"), handle(async (req, res) => send(res, await settlements.list(req.query, req.user))));
router.get("/settlements/pending", permission("finance"), handle(async (req, res) => send(res, await settlements.pending({ agency: req.query.agency, includeUntracked: req.query.includeUntracked === "true", search: req.query.search }, req.user))));
router.get("/settlements/:id", permission("finance"), handle(async (req, res) => send(res, await settlements.get(req.params.id, req.user))));
router.post(
  "/settlements",
  permission("finance"),
  handle(async (req, res) => {
    const input = parse(
      Joi.object({
        agency: text(150).required(),
        reference: text(150).allow(""),
        receivedAt: Joi.date().iso(),
        method: Joi.string().valid("BANK_TRANSFER", "CASH", "CHEQUE", "OTHER"),
        amount: Joi.number().min(-1e10).max(1e10).precision(2).required(),
        note: text(2000).allow(""),
        lines: Joi.array().min(1).max(500).items(Joi.object({
          orderId: id.required(),
          collected: money,
          fees: money,
          received: Joi.number().min(-1e10).max(1e10).precision(2),
          discrepancy: Joi.boolean(),
          note: text(500).allow(""),
        })).required(),
      }),
      req.body,
    );
    const result = await settlements.create(input, req.user);
    await logActivity(req, "CREATE", "CommerceSettlement", String(result._id), { summary: `Recorded settlement ${result.number} from ${result.agency} (${result.lines.length} orders)`, entity: { id: String(result._id), name: result.number } });
    send(res, result, 201);
  }),
);

// --------------------------------------------------------------- Inventory
const inventoryRead = authorize(["products.view", "products.manage", "ecommerce.inventory"]);
const inventoryWrite = authorize(["products.manage", "ecommerce.inventory"]);
router.get(
  "/inventory",
  inventoryRead,
  handle(async (req, res) => {
    const { page } = pagination(req.query);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const { thresholds } = await storeSettings.operations();
    const data = await inventory.overview({ search: req.query.search, status: req.query.status, page, limit, productId: req.query.productId && validId(req.query.productId) }, thresholds);
    // Cost prices only for finance or product managers.
    if (!domain.can(req.user, "ecommerce.finance") && !domain.can(req.user, "products.manage")) {
      data.rows = data.rows.map(({ costPrice, ...row }) => row);
      data.totals.stockValue = null;
    }
    send(res, data);
  }),
);
router.get(
  "/inventory/movements",
  inventoryRead,
  handle(async (req, res) => {
    const { page, limit } = pagination(req.query);
    const data = await inventory.movements({ productId: req.query.productId && validId(req.query.productId), variantId: req.query.variantId ? String(req.query.variantId).slice(0, 100) : undefined, page, limit });
    const User = require("../models/user.model");
    const actors = await User.find({ _id: { $in: [...new Set(data.rows.map((r) => String(r.actor)).filter((a) => mongoose.isValidObjectId(a)))] } }).select("fullName").lean();
    const names = new Map(actors.map((u) => [String(u._id), u.fullName]));
    const orderRows = await Order.find({ _id: { $in: data.rows.map((r) => r.orderId).filter(Boolean) } }).select("orderNumber").lean();
    const numbers = new Map(orderRows.map((o) => [String(o._id), o.orderNumber]));
    send(res, { ...data, rows: data.rows.map((r) => ({ ...r, actorName: names.get(String(r.actor)) || null, orderNumber: r.orderId ? numbers.get(String(r.orderId)) || null : null })) });
  }),
);
const adjustment = Joi.object({
  productId: id.required(),
  variantId: text(100).required(),
  mode: Joi.string().valid("delta", "set").default("delta"),
  value: Joi.number().integer().min(-1e6).max(1e6).required(),
  code: Joi.string().valid(...inventory.ADJUST_CODES).required(),
  note: text(500).allow(""),
  bucket: Joi.string().valid("quarantined", "damaged"),
  target: Joi.string().valid("sellable", "quarantined", "damaged").default("sellable"),
});
router.post(
  "/inventory/adjust",
  inventoryWrite,
  handle(async (req, res) => {
    const body = parse(Joi.object({ adjustments: Joi.array().min(1).max(200).items(adjustment).required() }), req.body);
    // All or nothing: a refused line (negative stock) leaves every variant as it was.
    const results = await transaction(async (session) => {
      const out = [];
      for (const a of body.adjustments) out.push({ productId: a.productId, variantId: a.variantId, delta: await inventory.adjust(a, req.user, session) });
      return out;
    });
    await logActivity(req, "UPDATE", "Inventory", "bulk", { summary: `Adjusted stock of ${results.filter((r) => r.delta).length} variant(s)`, entity: { id: "inventory", name: "Inventory" } });
    send(res, results);
  }),
);
router.patch(
  "/inventory/items",
  inventoryWrite,
  handle(async (req, res) => {
    const input = parse(
      Joi.object({
        productId: id.required(),
        variantId: text(100).required(),
        costPrice: money.allow(null),
        compareAtPrice: money.allow(null),
        lowStockThreshold: Joi.number().integer().min(0).max(1e6).allow(null),
        incoming: Joi.number().integer().min(0).max(1e6),
        location: text(100).allow(""),
      }).min(3),
      req.body,
    );
    if (input.costPrice !== undefined) domain.assert(domain.can(req.user, "ecommerce.finance") || domain.can(req.user, "products.manage"), "Cost prices need finance or product management permission", 403);
    const product = await Product.exists({ _id: input.productId, "commerce.variants.id": input.variantId });
    domain.assert(product, "Variant not found", 404);
    const { productId, variantId, ...changes } = input;
    const item = await InventoryItem.findOneAndUpdate({ productId, variantId }, { $set: { ...changes, updatedBy: req.user.uid } }, { upsert: true, new: true }).lean();
    send(res, item);
  }),
);

// --------------------------------------------------------------- Discounts
const discountInput = Joi.object({
  title: text(120).required(),
  method: Joi.string().valid("AUTOMATIC", "CODE").required(),
  code: Joi.string().trim().uppercase().max(40).when("method", { is: "CODE", then: Joi.required(), otherwise: Joi.forbidden() }),
  type: Joi.string().valid("PERCENTAGE", "FIXED", "FREE_SHIPPING", "SHIPPING_FIXED").required(),
  value: money.default(0),
  appliesTo: Joi.string().valid("ALL", "PRODUCTS", "FAMILIES").default("ALL"),
  productIds: Joi.array().max(200).items(id).default([]),
  familyIds: Joi.array().max(100).items(id).default([]),
  minQuantity: Joi.number().integer().min(0).max(1000).default(0),
  minSubtotal: money.default(0),
  startsAt: Joi.date().iso().allow(null),
  endsAt: Joi.date().iso().allow(null),
  usageLimit: Joi.number().integer().min(1).max(1e7).allow(null),
  channels: Joi.array().min(1).items(Joi.string().valid("online", "admin")).default(["online", "admin"]),
  active: Joi.boolean().default(true),
  revision: Joi.number().integer().min(0),
});
router.get(
  "/discounts",
  authorize(["ecommerce.discounts", "ecommerce.view", "products.manage"]),
  handle(async (req, res) => {
    const rows = await Discount.find().sort({ active: -1, createdAt: -1 }).limit(500).lean();
    send(res, rows.map(({ history, ...d }) => ({ ...d, status: discounts.statusOf(d) })));
  }),
);
async function saveDiscount(req, existingId) {
  const input = parse(discountInput, req.body);
  discounts.validate(input);
  const conflict = await discounts.findConflict(input, existingId);
  domain.assert(!conflict, `Conflicts with the discount “${conflict?.title}”: same code, or same kind of automatic offer on the same products and dates`, 409, "DISCOUNT_CONFLICT");
  const { revision, ...data } = input;
  if (existingId) {
    const saved = await Discount.findOneAndUpdate(
      { _id: existingId, revision: revision ?? -1 },
      { $set: data, $inc: { revision: 1 }, $push: { history: { actor: req.user.uid, at: new Date(), data } } },
      { new: true },
    ).lean();
    domain.assert(saved, "Discount changed. Reload before saving.", 409, "STALE_REVISION");
    return saved;
  }
  return (await Discount.create({ ...data, createdBy: req.user.uid, history: [{ actor: req.user.uid, at: new Date(), data }] })).toObject();
}
router.post("/discounts", permission("discounts"), handle(async (req, res) => {
  const saved = await saveDiscount(req);
  await logActivity(req, "CREATE", "CommerceDiscount", String(saved._id), { summary: `Created discount “${saved.title}”`, entity: { id: String(saved._id), name: saved.title } });
  send(res, saved, 201);
}));
router.put("/discounts/:id", permission("discounts"), handle(async (req, res) => {
  const saved = await saveDiscount(req, validId(req.params.id));
  await logActivity(req, "UPDATE", "CommerceDiscount", String(saved._id), { summary: `Updated discount “${saved.title}”`, entity: { id: String(saved._id), name: saved.title } });
  send(res, saved);
}));

// ------------------------------------------------------------ Draft orders
const draftInput = Joi.object({
  customer: Joi.object({ name: text(120).allow(""), phone: text(30).allow(""), email: Joi.string().email().max(254).allow("") }).default({}),
  items: Joi.array().max(50).items(Joi.object({ productId: id.required(), variantId: text(100).required(), quantity: Joi.number().integer().min(1).max(1000).required(), overrideUnitPrice: money, overrideReason: text(1000) })).default([]),
  delivery: Joi.object({ wilayaCode: text(30).allow(""), communeCode: text(30).allow(""), deliveryType: Joi.string().valid("home", "stopDesk"), address: text(300).allow(""), officeCode: text(30).allow("") }).default({}),
  discountCode: Joi.string().trim().uppercase().max(40).allow(""),
  requiresProduction: Joi.boolean(),
  note: text(3000).allow(""),
  revision: Joi.number().integer().min(0),
});
async function draftNumber() {
  const counter = await Counter.findOneAndUpdate({ _id: "drafts" }, { $inc: { value: 1 } }, { upsert: true, new: true });
  return `D-${String(counter.value).padStart(5, "0")}`;
}
const draftScope = (user) => (domain.can(user, "ecommerce.viewAll") ? {} : { createdBy: user.uid });
// A rough estimate shown in the list (the real quote happens on conversion).
async function estimate(draft) {
  try {
    if (!draft.items?.length || !draft.delivery?.wilayaCode || !draft.delivery?.communeCode) return null;
    const delivery = { wilayaCode: draft.delivery.wilayaCode, communeCode: draft.delivery.communeCode, deliveryType: draft.delivery.deliveryType || "home", ...(draft.delivery.deliveryType === "stopDesk" ? { officeCode: draft.delivery.officeCode } : { address: draft.delivery.address || "-----" }) };
    const quote = await pricing.calculate({ items: draft.items, delivery, discountCode: draft.discountCode }, { uid: draft.createdBy, role: "super_admin" });
    return quote.financials;
  } catch {
    return null;
  }
}
router.get("/drafts", permission("create"), handle(async (req, res) => {
  const { page, limit } = pagination(req.query);
  const filter = { ...draftScope(req.user), status: req.query.status === "CONVERTED" ? "CONVERTED" : "OPEN" };
  if (req.query.search) {
    const term = String(req.query.search).slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = [{ number: { $regex: term, $options: "i" } }, { "customer.name": { $regex: term, $options: "i" } }, { "customer.phone": { $regex: term.replace(/^0/, "") } }];
  }
  const [rows, count] = await Promise.all([DraftOrder.find(filter).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), DraftOrder.countDocuments(filter)]);
  send(res, { drafts: rows, count, page, limit });
}));
router.get("/drafts/:id", permission("create"), handle(async (req, res) => {
  const draft = await DraftOrder.findOne({ _id: validId(req.params.id), ...draftScope(req.user) }).lean();
  domain.assert(draft, "Draft not found", 404);
  send(res, draft);
}));
router.post("/drafts", permission("create"), handle(async (req, res) => {
  const input = parse(draftInput, req.body);
  const { revision, ...data } = input;
  if (data.customer?.phone) try { data.customer.phone = domain.normalizePhone(data.customer.phone); } catch { /* kept as typed until conversion */ }
  const draft = await DraftOrder.create({ ...data, number: await draftNumber(), createdBy: req.user.uid, updatedBy: req.user.uid });
  draft.estimate = await estimate(draft.toObject());
  await draft.save();
  send(res, draft.toObject(), 201);
}));
router.put("/drafts/:id", permission("create"), handle(async (req, res) => {
  const input = parse(draftInput, req.body);
  const { revision, ...data } = input;
  if (data.customer?.phone) try { data.customer.phone = domain.normalizePhone(data.customer.phone); } catch { /* kept as typed */ }
  const draft = await DraftOrder.findOneAndUpdate(
    { _id: validId(req.params.id), status: "OPEN", revision: revision ?? -1, ...draftScope(req.user) },
    { $set: { ...data, updatedBy: req.user.uid, estimate: await estimate({ ...data, createdBy: req.user.uid }) }, $inc: { revision: 1 } },
    { new: true },
  ).lean();
  domain.assert(draft, "Draft changed or was converted. Reload before saving.", 409, "STALE_REVISION");
  send(res, draft);
}));
router.delete("/drafts/:id", permission("create"), handle(async (req, res) => {
  const result = await DraftOrder.updateOne({ _id: validId(req.params.id), status: "OPEN", ...draftScope(req.user) }, { $set: { status: "DELETED", updatedBy: req.user.uid } });
  domain.assert(result.modifiedCount === 1, "Draft not found", 404);
  send(res, { deleted: true });
}));
// Converting needs the same complete data as a new order; the draft keeps a
// link to the order it became and cannot be converted twice.
router.post("/drafts/:id/convert", permission("create"), handle(async (req, res) => {
  const draft = await DraftOrder.findOne({ _id: validId(req.params.id), ...draftScope(req.user) }).lean();
  domain.assert(draft, "Draft not found", 404);
  if (draft.status === "CONVERTED") {
    const existing = await Order.findById(draft.convertedOrderId).lean();
    return send(res, orders.present(existing, req.user));
  }
  domain.assert(draft.status === "OPEN", "Draft not found", 404);
  const d = draft.delivery || {};
  const input = parse(validators.create, {
    customer: { name: draft.customer?.name || "", phone: draft.customer?.phone || "", email: draft.customer?.email || "" },
    items: draft.items,
    delivery: { wilayaCode: d.wilayaCode, communeCode: d.communeCode, deliveryType: d.deliveryType || "home", ...(d.deliveryType === "stopDesk" ? { officeCode: d.officeCode } : { address: d.address }) },
    discountCode: draft.discountCode || "",
    requiresProduction: draft.requiresProduction,
    internalNote: draft.note || "",
    expectedQuote: "0".repeat(64),
  });
  const quote = await pricing.calculate(input, req.user);
  domain.assert(!req.body?.expectedQuote || req.body.expectedQuote === quote.quoteFingerprint, "Prices changed since you reviewed the draft", 409, "STALE_CHECKOUT_QUOTE");
  const order = await orders.create({ ...input, expectedQuote: quote.quoteFingerprint }, `draft-${draft._id}`, req.user, { draftId: draft._id });
  await DraftOrder.updateOne({ _id: draft._id }, { $set: { status: "CONVERTED", convertedOrderId: order._id, convertedAt: new Date(), updatedBy: req.user.uid } });
  send(res, orders.present(order, req.user), 201);
}));

// ------------------------------------------------------ Abandoned checkouts
router.get("/abandoned-checkouts", permission("customers"), handle(async (req, res) => {
  const { page, limit } = pagination(req.query);
  const status = ["OPEN", "CONTACTED", "RECOVERED", "DISMISSED"].includes(req.query.status) ? req.query.status : "OPEN";
  // Visitors still typing are not shown for the first 30 minutes.
  const filter = { status, ...(status === "OPEN" ? { lastActivityAt: { $lte: new Date(Date.now() - 30 * 60000) } } : {}) };
  const [rows, count] = await Promise.all([
    CheckoutSession.find(filter).select("-token -attribution.sessionId -attribution.visitorId").sort({ lastActivityAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    CheckoutSession.countDocuments(filter),
  ]);
  send(res, { sessions: rows, count, page, limit });
}));
router.patch("/abandoned-checkouts/:id", permission("customers"), handle(async (req, res) => {
  const input = parse(Joi.object({ status: Joi.string().valid("CONTACTED", "DISMISSED", "OPEN").required(), note: text(1000).allow("") }), req.body);
  const updated = await CheckoutSession.findOneAndUpdate(
    { _id: validId(req.params.id), status: { $ne: "RECOVERED" } },
    { $set: { status: input.status, note: input.note, ...(input.status === "CONTACTED" ? { contactedBy: req.user.uid, contactedAt: new Date() } : {}) } },
    { new: true },
  ).select("-token").lean();
  domain.assert(updated, "Checkout not found", 404);
  send(res, updated);
}));
router.post("/abandoned-checkouts/:id/draft", permission(["customers", "create"]), handle(async (req, res) => {
  const session = await CheckoutSession.findById(validId(req.params.id)).lean();
  domain.assert(session, "Checkout not found", 404);
  const draft = await DraftOrder.create({
    number: await draftNumber(),
    customer: { name: session.name || "", phone: session.phone },
    items: (session.items || []).map((i) => ({ productId: i.productId, variantId: i.variantId, quantity: i.quantity })),
    delivery: session.delivery || {},
    note: `From abandoned checkout of ${new Date(session.lastActivityAt).toISOString().slice(0, 10)}`,
    createdBy: req.user.uid,
    updatedBy: req.user.uid,
  });
  await CheckoutSession.updateOne({ _id: session._id }, { $set: { status: "CONTACTED", contactedBy: req.user.uid, contactedAt: new Date() } });
  send(res, draft.toObject(), 201);
}));

// ------------------------------------------------------------- Saved views
router.get("/saved-views", permission("view"), handle(async (req, res) => {
  const scope = ["orders", "customers", "products"].includes(req.query.scope) ? req.query.scope : "orders";
  send(res, await SavedView.find({ scope, $or: [{ owner: req.user.uid }, { shared: true }] }).sort({ position: 1, createdAt: 1 }).lean());
}));
router.post("/saved-views", permission("view"), handle(async (req, res) => {
  const input = parse(Joi.object({ name: text(60).required(), query: Joi.string().max(2000).allow("").required(), scope: Joi.string().valid("orders", "customers", "products").default("orders"), shared: Joi.boolean().default(false) }), req.body);
  domain.assert(!input.shared || domain.can(req.user, "ecommerce.viewAll"), "Sharing views needs access to all orders", 403);
  domain.assert((await SavedView.countDocuments({ owner: req.user.uid })) < 30, "You can keep up to 30 saved views", 409);
  send(res, (await SavedView.create({ ...input, owner: req.user.uid })).toObject(), 201);
}));
router.patch("/saved-views/:id", permission("view"), handle(async (req, res) => {
  const input = parse(Joi.object({ name: text(60), query: Joi.string().max(2000).allow(""), shared: Joi.boolean() }).min(1), req.body);
  const view = await SavedView.findOneAndUpdate({ _id: validId(req.params.id), owner: req.user.uid }, { $set: input }, { new: true }).lean();
  domain.assert(view, "View not found", 404);
  send(res, view);
}));
router.delete("/saved-views/:id", permission("view"), handle(async (req, res) => {
  const result = await SavedView.deleteOne({ _id: validId(req.params.id), owner: req.user.uid });
  domain.assert(result.deletedCount === 1, "View not found", 404);
  send(res, { deleted: true });
}));

// --------------------------------------------------------- Customer segments
router.get("/customer-segments", permission("customers"), handle(async (req, res) => send(res, await segmentCounts(req.user))));
async function segmentSets(user) {
  const { thresholds } = await storeSettings.operations();
  const scope = orders.scope(user);
  const inactiveBefore = new Date(Date.now() - thresholds.inactiveCustomerDays * 86400e3);
  const rows = await Order.aggregate([
    { $match: Order.find().cast(Order, { $and: [scope, { customerId: { $ne: null } }] }) },
    {
      $group: {
        _id: "$customerId",
        orders: { $sum: 1 },
        deliveredValue: { $sum: { $cond: [{ $eq: ["$commercialStatus", "DELIVERED"] }, "$financials.total", 0] } },
        last: { $max: "$createdAt" },
        unresolved: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $not: [{ $in: ["$commercialStatus", ["DELIVERED", "RETURNED", "CANCELLED"]] }] },
                  { $or: [{ $eq: ["$commercialStatus", "FAILED_DELIVERY"] }, { $eq: ["$hold.active", true] }, { $gt: [{ $size: { $filter: { input: { $ifNull: ["$issues", []] }, cond: { $eq: ["$$this.status", "OPEN"] } } } }, 0] }] },
                ],
              },
              1,
              0,
            ],
          },
        },
      },
    },
  ]);
  return {
    new: rows.filter((r) => r.orders === 1).map((r) => r._id),
    returning: rows.filter((r) => r.orders >= 2).map((r) => r._id),
    highValue: rows.filter((r) => r.deliveredValue >= thresholds.highValueCustomer).map((r) => r._id),
    inactive: rows.filter((r) => r.last < inactiveBefore).map((r) => r._id),
    unresolved: rows.filter((r) => r.unresolved > 0).map((r) => r._id),
    thresholds,
  };
}
async function segmentCounts(user) {
  const sets = await segmentSets(user);
  const followUp = await Customer.countDocuments({ nextFollowUpAt: { $ne: null } });
  return { new: sets.new.length, returning: sets.returning.length, highValue: sets.highValue.length, inactive: sets.inactive.length, unresolved: sets.unresolved.length, followUp, thresholds: { highValueCustomer: sets.thresholds.highValueCustomer, inactiveCustomerDays: sets.thresholds.inactiveCustomerDays } };
}

// ---------------------------------------------------------- Marketing spend
router.get("/marketing/spend", authorize(["ecommerce.marketing", "ecommerce.finance", "ecommerce.reports"]), handle(async (req, res) => {
  send(res, await MarketingSpend.find().sort({ from: -1 }).limit(500).lean());
}));
router.post("/marketing/spend", authorize(["ecommerce.marketing", "ecommerce.finance"]), handle(async (req, res) => {
  const input = parse(Joi.object({ source: text(100).allow(""), campaign: text(160).allow(""), channel: text(60).allow(""), from: Joi.date().iso().required(), to: Joi.date().iso().min(Joi.ref("from")).required(), amount: money.required(), note: text(500).allow("") }).or("source", "campaign"), req.body);
  domain.assert(input.source || input.campaign, "Campaign or source required");
  send(res, (await MarketingSpend.create({ ...input, createdBy: req.user.uid })).toObject(), 201);
}));
router.delete("/marketing/spend/:id", authorize(["ecommerce.marketing", "ecommerce.finance"]), handle(async (req, res) => {
  const result = await MarketingSpend.deleteOne({ _id: validId(req.params.id) });
  domain.assert(result.deletedCount === 1, "Entry not found", 404);
  send(res, { deleted: true });
}));

// ----------------------------------------------------- Operations settings
router.get("/settings/operations", permission("view"), handle(async (req, res) => {
  const current = await storeSettings.current();
  send(res, { ...(await storeSettings.operations()), revision: current.revision });
}));
router.patch("/settings/operations", permission("settings"), handle(async (req, res) => {
  const positive = (max) => Joi.number().min(0).max(max);
  const input = parse(
    Joi.object({
      revision: Joi.number().integer().min(0).required(),
      agencies: Joi.array().max(30).items(Joi.object({ name: text(100).required(), active: Joi.boolean().default(true), phone: text(40).allow(""), note: text(300).allow("") })),
      thresholds: Joi.object({
        confirmationHours: positive(720), retryHours: positive(720), maxAttempts: Joi.number().integer().min(1).max(50),
        fulfillmentDays: positive(365), settlementDays: positive(365), inspectionDays: positive(365), lowStock: Joi.number().integer().min(0).max(1e6),
        highValueCustomer: positive(1e10), inactiveCustomerDays: positive(3650),
      }),
      automation: Joi.object({
        autoAssign: Joi.boolean(),
        assignees: Joi.array().max(50).items(id),
        reminders: Joi.object().pattern(Joi.string().valid("overdueConfirmation", "callbacks", "fulfillmentDelays", "failedDeliveries", "returnInspection", "settlements", "lowStock", "abandonedCheckouts"), Joi.boolean()),
      }),
      orders: Joi.object({ inspectionRequired: Joi.boolean(), abandonedCheckouts: Joi.boolean() }),
    }).min(2),
    req.body,
  );
  const { revision, ...changes } = input;
  const result = await storeSettings.updateOperations(changes, revision, req.user);
  await logActivity(req, "UPDATE", "CommerceSettings", "store", { summary: `Updated order operations settings (${Object.keys(changes).join(", ")})`, entity: { id: "store", name: "E-commerce settings" }, changedFields: Object.keys(changes) });
  send(res, { ...result.operations, revision: result.revision });
}));

module.exports = router;
module.exports.segmentSets = segmentSets;
