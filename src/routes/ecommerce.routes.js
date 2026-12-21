const router = require("express").Router();
const mongoose = require("mongoose");
const Joi = require("joi");
const rateLimit = require("express-rate-limit");
const { authSanWater, authorize } = require("../middlewares");
const { publicSubmissionLimiter } = require("../middlewares/rateLimit");
const Product = require("../models/product.model");
const Order = require("../models/ecommerceOrder.model");
const Customer = require("../models/customer.model");
const User = require("../models/user.model");
const { ImportBatch } = require("../models/commerceSupport.model");
const validators = require("../middlewares/validators/schemas/ecommerceValidator");
const domain = require("../services/ecommerce/domain");
const orders = require("../services/ecommerce/order.service");
const pricing = require("../services/ecommerce/pricing.service");
const catalog = require("../services/ecommerce/catalog.service");
const imports = require("../services/ecommerce/import.service");
const reports = require("../services/ecommerce/analytics.service");
const tracking = require("../services/analytics/tracking");
const storeSettings = require("../services/ecommerce/settings.service");
const { logActivity } = require("../utils/logger");
const handle = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res)).catch(next);
const send = (res, data, status = 200) =>
  res.status(status).json({ success: true, data });
const permission = (name) => authorize(`ecommerce.${name}`);
const validId = (value) => {
  domain.assert(mongoose.isValidObjectId(value), "Invalid identifier", 400);
  return value;
};
const pagination = (q) => ({
  page: Math.min(1e6, Math.max(1, Math.floor(Number(q.page) || 1))),
  limit: Math.min(100, Math.max(1, Math.floor(Number(q.limit) || 20))),
});
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
const quoteLimiter = rateLimit({
  windowMs: 60000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
});
router.get(
  "/products",
  quoteLimiter,
  handle(async (req, res) => {
    const { page, limit } = pagination(req.query);
    const filter = {
      isActive: true,
      "commerce.published": true,
      salesMode: { $in: ["ecommerce", "both"] },
    };
    const [products, count] = await Promise.all([
      Product.find(filter)
        .sort({ _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Product.countDocuments(filter),
    ]);
    send(res, {
      products: products.map(({ _id, name, productId, gallery, serialNumber, slug }) => ({ _id, name, productId, gallery, serialNumber, slug })),
      count,
      page,
      limit,
    });
  }),
);
const hasPublishedVariants = (product) => {
  const variants = product?.commerce?.variants || [];
  return variants.some(v => v.enabled) &&
    variants.every(v => !v.enabled || Number.isFinite(v.price ?? product.prices?.productPrice));
};
router.get(
  "/products/:reference",
  quoteLimiter,
  handle(async (req, res) => {
    const serial = { serialNumber: req.params.reference };
    const reference = req.query.by === "serial"
      ? serial
      : { $or: [serial, { slug: req.params.reference }] };
    const p = await Product.findOne({
      isActive: true,
      "commerce.published": true,
      salesMode: { $in: ["ecommerce", "both"] },
      ...reference,
    }).populate("family subFamily", "name slug").lean();
    domain.assert(p, "Product unavailable", 404, "PRODUCT_UNAVAILABLE");
    domain.assert(hasPublishedVariants(p),
      "Product unavailable", 404, "PRODUCT_UNAVAILABLE");
    send(res, catalog.publicProductDetails(p));
  }),
);
// Supply product-specific metadata to crawlers before the SPA loads.
router.get(
  "/products/:reference/render",
  handle(async (req, res) => {
    const { publicOrigin } = require("../services/newsMetadata");
    const productMetadata = require("../services/products/metadata");
    const { renderLandingHTML } = productMetadata;
    const product = await Product.findOne({
      serialNumber: req.params.reference,
      isActive: true,
      "commerce.published": true,
      salesMode: { $in: ["ecommerce", "both"] },
    }).lean();
    const shell = await fetch(new URL('/index.html', publicOrigin(true)), { signal: AbortSignal.timeout(8000), redirect: 'error' });
    domain.assert(shell.ok, "Public HTML shell unavailable", 503);
    const template = await shell.text();
    domain.assert(template.includes('</head>') && /id=["']root["']/.test(template), "Invalid public HTML shell", 503);
    const available = product && hasPublishedVariants(product);
    const metadata = available ? productMetadata(product, { path: `/products/landing_product/${encodeURIComponent(product.serialNumber)}` }) : {
      title: req.params.reference, description: '', robots: 'noindex,nofollow', openGraph: {}, twitter: {},
    };
    return res.status(available ? 200 : 404).type('html').send(renderLandingHTML(template, metadata));
  }),
);
router.post(
  "/quote",
  quoteLimiter,
  handle(async (req, res) =>
    send(
      res,
      pricing.publicQuote(await pricing.calculate(validators.parse(validators.quote, req.body))),
    ),
  ),
);
router.post(
  "/checkout",
  publicSubmissionLimiter,
  handle(async (req, res) => {
    domain.assert(
      await storeSettings.checkoutEnabled(),
      "Checkout is temporarily unavailable",
      503,
      "CHECKOUT_DISABLED",
    );
    const input = validators.parse(validators.create, req.body);
    // Acquisition comes from the signed analytics session cookie, never from
    // the request body. Checkout works the same when it is unavailable.
    const attribution = await tracking.resolveAttribution(req);
    send(
      res,
      orders.receipt(
        await orders.create(input, req.get("Idempotency-Key"), undefined, {
          attribution: attribution || undefined,
        }),
      ),
      201,
    );
  }),
);
// Abandoned checkout capture. Stored only once the visitor typed a valid
// Algerian phone number and chose products (never for anonymous visitors),
// only while the store setting is on, and deleted automatically after 30 days.
const sessionLimiter = rateLimit({ windowMs: 60000, limit: 20, standardHeaders: true, legacyHeaders: false, validate: { trustProxy: false } });
router.post(
  "/checkout/session",
  sessionLimiter,
  handle(async (req, res) => {
    const input = validators.parse(
      Joi.object({
        token: Joi.string().pattern(/^[a-zA-Z0-9_-]{16,80}$/).required(),
        phone: Joi.string().trim().max(30).required(),
        name: Joi.string().trim().max(120).allow(""),
        items: Joi.array().min(1).max(50).items(Joi.object({ productId: validators.id.required(), variantId: Joi.string().max(100).required(), quantity: Joi.number().integer().min(1).max(1000).required(), name: Joi.string().max(200).allow("") })).required(),
        delivery: Joi.object({ wilayaCode: Joi.string().max(30).allow(""), communeCode: Joi.string().max(30).allow(""), deliveryType: Joi.string().valid("home", "stopDesk"), address: Joi.string().max(300).allow(""), officeCode: Joi.string().max(30).allow("") }).default({}),
        estimate: Joi.number().min(0).max(1e9),
        landingPage: Joi.string().max(500).allow(""),
        website: Joi.string().valid("").default(""),
      }),
      req.body,
    );
    const { operations } = { operations: await storeSettings.operations() };
    if (!operations.orders.abandonedCheckouts) return send(res, { stored: false });
    let phone;
    try { phone = domain.normalizePhone(input.phone); } catch { return send(res, { stored: false }); }
    const { CheckoutSession } = require("../models/commerceOperations.model");
    const attribution = await tracking.resolveAttribution(req).catch(() => null);
    await CheckoutSession.updateOne(
      { token: input.token, status: { $in: ["OPEN", "CONTACTED"] } },
      {
        $set: { phone, name: input.name, items: input.items, delivery: input.delivery, estimate: input.estimate, landingPage: input.landingPage, lastActivityAt: new Date(), expiresAt: new Date(Date.now() + 30 * 86400000), ...(attribution ? { attribution } : {}) },
        $setOnInsert: { status: "OPEN" },
      },
      { upsert: true },
    ).catch((error) => { if (error.code !== 11000) throw error; });
    send(res, { stored: true });
  }),
);
router.use(authSanWater);
async function presentSettings() {
  const [settings, transactionsAvailable] = await Promise.all([
    storeSettings.current(),
    storeSettings.transactionsAvailable(),
  ]);
  const editor = settings.updatedBy
    ? await User.findById(settings.updatedBy).select("_id fullName").lean()
    : null;
  return {
    checkoutEnabled: settings.checkoutEnabled,
    partialPaymentsEnabled: settings.partialPaymentsEnabled,
    transactionsAvailable,
    deliveryProviders: ["manual"],
    sources: settings.sources,
    revision: settings.revision,
    updatedAt: settings.updatedAt,
    updatedBy: editor ? { _id: editor._id, fullName: editor.fullName } : null,
  };
}
router.get(
  "/settings",
  permission("view"),
  handle(async (req, res) => send(res, await presentSettings())),
);
// Store switches are changed only by staff with ecommerce.settings (or a
// super admin), use revision checks, and are recorded in the activity log.
router.patch(
  "/settings",
  permission("settings"),
  handle(async (req, res) => {
    const input = validators.parse(
      Joi.object({
        revision: Joi.number().integer().min(0).required(),
        checkoutEnabled: Joi.boolean().strict(),
        partialPaymentsEnabled: Joi.boolean().strict(),
      }).or("checkoutEnabled", "partialPaymentsEnabled"),
      req.body,
    );
    const { revision, ...changes } = input;
    const result = await storeSettings.update(changes, revision, req.user);
    const labels = { checkoutEnabled: "Checkout enabled", partialPaymentsEnabled: "Partial payments enabled" };
    const changed = Object.entries(result.changes).filter(([, change]) => change.before !== change.after);
    if (changed.length)
      await logActivity(req, "UPDATE", "CommerceSettings", "store", {
        summary: `Updated E-commerce settings: ${changed.map(([key, change]) => `${labels[key]} ${change.after ? "on" : "off"}`).join(", ")}`,
        entity: { id: "store", name: "E-commerce settings" },
        changedFields: changed.map(([key]) => key),
        changes: changed.map(([key, change]) => ({
          field: key,
          label: labels[key],
          before: change.before ? "Yes" : "No",
          after: change.after ? "Yes" : "No",
        })),
      });
    send(res, await presentSettings());
  }),
);
router.get(
  "/staff",
  permission("view"),
  handle(async (req, res) =>
    send(
      res,
      await User.find({
        $or: [{ role: "super_admin" }, { permissions: "ecommerce.view" }],
      })
        .select("_id fullName")
        .limit(200)
        .lean(),
    ),
  ),
);
router.get(
  "/catalog",
  authorize([
    "products.view",
    "products.manage",
    "ecommerce.create",
    "ecommerce.edit",
    "ecommerce.import",
  ]),
  handle(async (req, res) => {
    const { page, limit } = pagination(req.query),
      filter = {};
    if (req.query.search)
      filter.$or = ["name", "productId", "serialNumber"].map((key) => ({
        [key]: {
          $regex: String(req.query.search)
            .slice(0, 100)
            .replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
          $options: "i",
        },
      }));
    // Every product sold online, published or not (inventory view).
    if (req.query.commerce === "true")
      filter.salesMode = { $in: ["ecommerce", "both"] };
    if (req.query.sellable === "true")
      Object.assign(filter, {
        isActive: true,
        "commerce.published": true,
        salesMode: { $in: ["ecommerce", "both"] },
      });
    const [products, count] = await Promise.all([
      Product.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Product.countDocuments(filter),
    ]);
    send(res, { products, count, page, limit });
  }),
);
router.get(
  "/catalog/:id",
  authorize(["products.view", "products.manage"]),
  handle(async (req, res) => {
    const p = await Product.findById(validId(req.params.id)).lean();
    domain.assert(p, "Product not found", 404);
    send(res, p);
  }),
);
router.post(
  "/catalog/variants",
  authorize("products.manage"),
  handle(async (req, res) => {
    const schema = Joi.object({
      options: validators.options.required(),
      existing: Joi.array().max(100).items(validators.variant),
      prefix: Joi.string().max(50),
    });
    const input = validators.parse(schema, req.body);
    send(
      res,
      domain.generateVariants(input.options, input.existing, input.prefix),
    );
  }),
);
router.post(
  "/catalog/price-preview",
  authorize("products.manage"),
  handle(async (req, res) => {
    const input = validators.parse(validators.product, req.body);
    domain.validateCommerce(input.commerce, input.basePrice);
    const p = {
      isActive: true,
      salesMode: "ecommerce",
      prices: { productPrice: input.basePrice },
      commerce: {
        ...input.commerce,
        published: true,
        variants: input.commerce.variants.map((v) => ({
          ...v,
          trackStock: false,
        })),
      },
    };
    send(
      res,
      p.commerce.variants
        .filter((v) => v.enabled)
        .map((v) =>
          domain.priceItem(p, {
            variantId: v.id,
            quantity:
              input.commerce.offer?.type === "quantity"
                ? input.commerce.offer.minQuantity || 2
                : 1,
          }),
        ),
    );
  }),
);
router.post(
  "/catalog",
  authorize("products.manage"),
  handle(async (req, res) =>
    send(
      res,
      await catalog.save(
        null,
        validators.parse(validators.product, req.body),
        req.user,
      ),
      201,
    ),
  ),
);
router.put(
  "/catalog/:id",
  authorize("products.manage"),
  handle(async (req, res) =>
    send(
      res,
      await catalog.save(
        validId(req.params.id),
        validators.parse(validators.product, req.body),
        req.user,
      ),
    ),
  ),
);
router.post(
  "/admin/quote",
  authorize(["ecommerce.create", "ecommerce.edit"]),
  handle(async (req, res) =>
    send(
      res,
      await pricing.calculate(
        validators.parse(validators.quote, req.body),
        req.user,
      ),
    ),
  ),
);
router.get(
  "/orders",
  permission("view"),
  handle(async (req, res) => {
    const { page, limit } = pagination(req.query),
      filter = await orders.filtersFor(req.query, req.user);
    const [data, count] = await Promise.all([
      Order.find(filter)
        .select(
          "-events -internalNotes -originalData -operations -idempotencyKey -requestHash",
        )
        .sort(orders.sortFor(req.query.sort))
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Order.countDocuments(filter),
    ]);
    send(res, {
      orders: data.map((o) => orders.present(o, req.user)),
      count,
      page,
      limit,
    });
  }),
);
router.get(
  "/orders/counts",
  permission("view"),
  handle(async (req, res) => send(res, await orders.counts(req.query, req.user))),
);
router.post(
  "/orders",
  permission("create"),
  handle(async (req, res) =>
    send(
      res,
      orders.present(
        await orders.create(
          validators.parse(validators.create, req.body),
          req.get("Idempotency-Key"),
          req.user,
        ),
        req.user,
      ),
      201,
    ),
  ),
);
router.get(
  "/orders/:id",
  permission("view"),
  handle(async (req, res) => {
    const o = await Order.findOne({
      _id: validId(req.params.id),
      ...orders.scope(req.user),
    }).lean();
    domain.assert(o, "Order not found", 404);
    send(res, orders.present(o, req.user));
  }),
);
router.get(
  "/orders/:id/next",
  permission("view"),
  handle(async (req, res) =>
    send(res, await orders.next(validId(req.params.id), req.query, req.user)),
  ),
);
router.post(
  "/orders/:id/actions",
  permission("view"),
  handle(async (req, res) => {
    try {
      const input = validators.parse(validators.action, req.body);
      const order = await orders.act(validId(req.params.id), input, req.user);
      return send(res, order);
    } catch (error) {
      // Expected domain errors are safe to return. Do not log order payloads,
      // validator values or database error messages containing customer data.
      if (error.statusCode && (error.statusCode < 500 || error.key)) {
        return res.status(error.statusCode).json({ message: error.message, code: error.key, errorCode: error.statusCode });
      }
      const conflict = error.name === 'VersionError' || error.code === 11000;
      const status = conflict ? 409 : error.statusCode || (error.name === 'ValidationError' ? 422 : 500);
      const code = conflict ? 'STALE_REVISION' : error.key || 'ORDER_ACTION_FAILED';
      console.error('Order action failed', { name: error.name, code, status, stack: String(error.stack || '').split('\n').slice(1, 6) });
      return res.status(status).json({ message: conflict ? 'Order changed. Reload before retrying.' : 'Order action failed', code, errorCode: status });
    }
  }),
);
// Bulk operations run each order through the same single-order action, so
// permissions, lifecycle rules, stock and revisions are checked per order.
// Results distinguish applied, skipped (not eligible) and failed orders.
router.post(
  "/orders/bulk/action",
  permission("view"),
  handle(async (req, res) => {
    const body = validators.parse(
      Joi.object({
        action: Joi.string().valid("transition", "assign", "delivery", "fulfillmentStage", "hold", "release").default("transition"),
        orders: Joi.array()
          .min(1)
          .max(50)
          .items(
            Joi.object({
              id: validators.id.required(),
              revision: Joi.number().integer().min(0).required(),
              requestId: Joi.string().guid({ version: "uuidv4" }).required(),
            }),
          )
          .required(),
        target: Joi.string()
          .valid(...Object.keys(domain.STATES))
          .when("action", { is: "transition", then: Joi.required(), otherwise: Joi.forbidden() }),
        reason: Joi.string().trim().max(1000),
        assignment: validators.id.allow(null).when("action", { is: "assign", then: Joi.required(), otherwise: Joi.forbidden() }),
        deliveryStatus: Joi.string().valid(...Object.keys(require("../services/ecommerce/dimensions").DELIVERY_LIFECYCLE)).when("action", { is: "delivery", then: Joi.required(), otherwise: Joi.forbidden() }),
        stage: Joi.string().valid("CONFIRMED", "AWAITING_STOCK", "PREPARING", "AWAITING_PRODUCTION", "PACKED").when("action", { is: "fulfillmentStage", then: Joi.required(), otherwise: Joi.forbidden() }),
        collected: Joi.boolean(),
      }),
      req.body,
    );
    domain.assert(
      (body.action !== "transition" || !["CANCELLED", "RETURNING"].includes(body.target) || body.reason) &&
        (body.action !== "hold" || body.reason),
      "Reason required",
    );
    const results = [];
    for (const o of body.orders) {
      const common = { revision: o.revision, requestId: o.requestId };
      const input = body.action === "assign"
        ? { ...common, action: "assign", assignment: body.assignment }
        : body.action === "delivery"
          ? { ...common, action: "delivery", deliveryStatus: body.deliveryStatus, ...(body.reason ? { note: body.reason, reason: body.reason } : {}), ...(body.collected ? { collected: true } : {}) }
          : body.action === "fulfillmentStage"
            ? { ...common, action: "fulfillmentStage", stage: body.stage }
            : body.action === "hold"
              ? { ...common, action: "hold", reason: body.reason }
              : body.action === "release"
                ? { ...common, action: "release" }
                : {
                    ...common,
                    action: "transition",
                    target: body.target,
                    ...(body.reason ? { reason: body.reason } : {}),
                  };
      try {
        results.push({ id: o.id, status: "applied", order: await orders.act(o.id, input, req.user) });
      } catch (error) {
        const code = error.statusCode || error.status;
        // 409/403: the order is not eligible for this user (state, stock,
        // revision, permission) and was left untouched.
        results.push({ id: o.id, status: [403, 409, 422].includes(code) ? "skipped" : "failed", error: error.message });
      }
    }
    send(res, results);
  }),
);
router.get(
  "/customers",
  permission("customers"),
  handle(async (req, res) => {
    const { page, limit } = pagination(req.query),
      filter = {};
    if (!domain.can(req.user, "ecommerce.viewAll"))
      filter._id = {
        $in: await Order.find(orders.scope(req.user)).distinct("customerId"),
      };
    if (req.query.phone) filter.phone = domain.normalizePhone(req.query.phone);
    if (req.query.search) {
      const raw = String(req.query.search).trim().slice(0, 120);
      const term = raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const digits = raw.replace(/\D/g, "").replace(/^(?:213|0)/, "");
      filter.$or = [
        { name: { $regex: term, $options: "i" } },
        ...(digits.length >= 3 ? [{ phone: { $regex: digits } }, { secondaryPhone: { $regex: digits } }] : []),
      ];
    }
    if (req.query.wilaya) filter["delivery.wilayaCode"] = String(req.query.wilaya).slice(0, 30);
    // Segments are computed from verified order history (see customer-segments).
    if (req.query.segment) {
      const segment = String(req.query.segment);
      if (segment === "followUp") filter.nextFollowUpAt = { $ne: null };
      else {
        const sets = await require("./ecommerceOperations.routes").segmentSets(req.user);
        domain.assert(Array.isArray(sets[segment]), "Invalid segment", 400);
        filter._id = filter._id ? { $in: sets[segment].filter((x) => filter._id.$in.some((y) => String(y) === String(x))) } : { $in: sets[segment] };
      }
    }
    const [customers, count] = await Promise.all([
      Customer.find(filter)
        .sort({ updatedAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Customer.countDocuments(filter),
    ]);
    // Order statistics for this page only, within the viewer's order scope.
    const stats = customers.length
      ? await Order.aggregate([
          {
            $match: Order.find().cast(Order, {
              $and: [orders.scope(req.user), { customerId: { $in: customers.map((c) => c._id) } }],
            }),
          },
          {
            $group: {
              _id: "$customerId",
              orderCount: { $sum: 1 },
              orderValue: {
                $sum: { $cond: [{ $in: ["$commercialStatus", ["CANCELLED", "RETURNED"]] }, 0, "$financials.total"] },
              },
              delivered: { $sum: { $cond: [{ $eq: ["$commercialStatus", "DELIVERED"] }, 1, 0] } },
              cancelled: { $sum: { $cond: [{ $eq: ["$commercialStatus", "CANCELLED"] }, 1, 0] } },
              returned: { $sum: { $cond: [{ $in: ["$commercialStatus", ["RETURNING", "RETURNED"]] }, 1, 0] } },
              lastOrderAt: { $max: "$createdAt" },
            },
          },
        ])
      : [];
    const byId = new Map(stats.map((row) => [String(row._id), row]));
    send(res, {
      customers: customers.map(({ history, ...c }) => {
        const row = byId.get(String(c._id));
        return {
          ...c,
          stats: {
            orderCount: row?.orderCount || 0,
            orderValue: domain.round(row?.orderValue || 0),
            delivered: row?.delivered || 0,
            cancelled: row?.cancelled || 0,
            returned: row?.returned || 0,
            lastOrderAt: row?.lastOrderAt || null,
          },
        };
      }),
      count,
      page,
      limit,
    });
  }),
);
router.get(
  "/customers/:id",
  permission("customers"),
  handle(async (req, res) => {
    const customer = await Customer.findById(validId(req.params.id)).lean();
    domain.assert(customer, "Customer not found", 404);
    domain.assert(
      domain.can(req.user, "ecommerce.viewAll") ||
        (await Order.exists({
          customerId: customer._id,
          ...orders.scope(req.user),
        })),
      "Customer not found in your scope",
      404,
    );
    const { page, limit } = pagination(req.query),
      filter = { customerId: customer._id, ...orders.scope(req.user) };
    const [history, stats, count] = await Promise.all([
      Order.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Order.aggregate([
        { $match: Order.find().cast(Order, filter) },
        {
          $group: {
            _id: null,
            orderCount: { $sum: 1 },
            delivered: { $sum: { $cond: [{ $eq: ["$commercialStatus", "DELIVERED"] }, 1, 0] } },
            cancelled: { $sum: { $cond: [{ $eq: ["$commercialStatus", "CANCELLED"] }, 1, 0] } },
            returned: { $sum: { $cond: [{ $eq: ["$commercialStatus", "RETURNED"] }, 1, 0] } },
            orderValue: {
              $sum: { $cond: [{ $in: ["$commercialStatus", ["CANCELLED", "RETURNED"]] }, 0, "$financials.total"] },
            },
            received: {
              $sum: { $subtract: [{ $add: ["$payment.paid", "$payment.collected"] }, "$payment.refunded"] },
            },
            lastOrderAt: { $max: "$createdAt" },
            realizedPurchases: {
              $sum: {
                $cond: [
                  { $eq: ["$commercialStatus", "DELIVERED"] },
                  {
                    $max: [
                      0,
                      {
                        $subtract: [
                          {
                            $subtract: [
                              "$financials.subtotal",
                              "$financials.discount",
                            ],
                          },
                          "$payment.refunded",
                        ],
                      },
                    ],
                  },
                  0,
                ],
              },
            },
          },
        },
      ]),
      Order.countDocuments(filter),
    ]);
    const summary = stats[0] || { orderCount: 0, delivered: 0, cancelled: 0, returned: 0, orderValue: 0, received: 0, lastOrderAt: null, realizedPurchases: 0 };
    summary.averageOrderValue = summary.delivered ? domain.round(summary.realizedPurchases / summary.delivered) : null;
    // Facts from order history only (no scoring): refused deliveries count.
    [summary.failedDeliveries, summary.returnedUndelivered] = await Promise.all([
      Order.countDocuments({ ...filter, events: { $elemMatch: { "data.after": "FAILED_DELIVERY" } } }),
      Order.countDocuments({ ...filter, commercialStatus: "RETURNED", events: { $not: { $elemMatch: { "data.after": "DELIVERED" } } } }),
    ]);
    const addresses = await Order.aggregate([
      { $match: Order.find().cast(Order, filter) },
      { $group: { _id: { w: "$delivery.wilayaCode", c: "$delivery.communeCode", t: "$delivery.deliveryType", a: "$delivery.address", o: "$delivery.office.code" }, wilayaName: { $first: "$delivery.wilayaName" }, communeName: { $first: "$delivery.communeName" }, office: { $first: "$delivery.office" }, uses: { $sum: 1 }, last: { $max: "$createdAt" } } },
      { $sort: { last: -1 } },
      { $limit: 10 },
    ]);
    send(res, {
      customer,
      addresses: addresses.map((a) => ({ wilayaCode: a._id.w, communeCode: a._id.c, deliveryType: a._id.t, address: a._id.a, wilayaName: a.wilayaName, communeName: a.communeName, office: a.office, uses: a.uses, lastUsedAt: a.last })),
      orders: history.map((o) => orders.present(o, req.user)),
      stats: summary,
      count,
      page,
      limit,
    });
  }),
);
router.patch(
  "/customers/:id",
  permission("customers"),
  handle(async (req, res) => {
    domain.assert(
      domain.can(req.user, "ecommerce.viewAll") ||
        (await Order.exists({
          customerId: validId(req.params.id),
          ...orders.scope(req.user),
        })),
      "Customer not found in your scope",
      404,
    );
    const input = validators.parse(
      Joi.object({
        revision: Joi.number().integer().min(0).required(),
        notes: Joi.string().max(3000).allow(""),
        secondaryPhone: Joi.string().max(30).allow(""),
        nextFollowUpAt: Joi.date().iso().allow(null),
      }),
      req.body,
    );
    const { revision, ...changes } = input;
    if (changes.secondaryPhone)
      changes.secondaryPhone = domain.normalizePhone(changes.secondaryPhone);
    const result = await Customer.findOneAndUpdate(
      { _id: validId(req.params.id), revision },
      {
        $set: changes,
        $inc: { revision: 1 },
        $push: {
          history: {
            actor: req.user.uid,
            at: new Date(),
            revision: revision + 1,
            data: changes,
          },
        },
      },
      { new: true },
    );
    domain.assert(result, "Customer changed. Reload before saving.", 409);
    send(res, result);
  }),
);
router.get(
  "/reports",
  permission("reports"),
  permission("view"),
  handle(async (req, res) =>
    send(res, await reports.report(req.query, req.user)),
  ),
);
router.get("/imports/template", permission("import"), (req, res) => {
  res
    .type("text/csv")
    .attachment("sanwater-orders.csv")
    .send(
      "name,phone,product,variant,quantity,wilaya,commune,deliveryType,office,address,externalReference,status\r\n",
    );
});
router.get(
  "/imports",
  permission("import"),
  handle(async (req, res) => {
    const { page, limit } = pagination(req.query),
      filter = domain.can(req.user, "ecommerce.viewAll")
        ? {}
        : { createdBy: req.user.uid };
    send(res, {
      batches: await ImportBatch.find(filter)
        .select("filename createdAt results")
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      count: await ImportBatch.countDocuments(filter),
      page,
      limit,
    });
  }),
);
router.post(
  "/imports",
  permission("import"),
  require("express").raw({ type: "application/octet-stream", limit: "5mb" }),
  handle(async (req, res) => {
    let filename;
    try {
      filename = decodeURIComponent(req.get("X-File-Name") || "");
    } catch {
      domain.fail("Invalid filename", 400);
    }
    domain.assert(
      filename.length > 0 && filename.length <= 255,
      "Invalid filename",
      400,
    );
    const batch = await imports.upload(
      { buffer: req.body, originalname: filename },
      req.user,
    );
    send(res, await imports.preview(batch._id, {}, req.user));
  }),
);
router.post(
  "/imports/:id/preview",
  permission("import"),
  handle(async (req, res) => {
    const mappings = validators.parse(
      Joi.object({
        updateNew: Joi.boolean(),
        columns: Joi.object().pattern(
          Joi.string().valid(
            ...[
              "name",
              "phone",
              "product",
              "variant",
              "quantity",
              "wilaya",
              "commune",
              "deliveryType",
              "office",
              "address",
              "externalReference",
              "status",
            ],
          ),
          Joi.string().max(100),
        ),
        products: Joi.object()
          .max(1000)
          .pattern(
            /^.{1,300}$/,
            Joi.object({
              productId: validators.id.required(),
              variantId: Joi.string().max(100).required(),
            }),
          ),
        wilayas: Joi.object()
          .max(1000)
          .pattern(/^.{1,300}$/, Joi.string().max(30)),
        communes: Joi.object()
          .max(1000)
          .pattern(/^.{1,300}$/, Joi.string().max(30)),
      }),
      req.body,
    );
    send(
      res,
      await imports.preview(validId(req.params.id), mappings, req.user),
    );
  }),
);
router.post(
  "/imports/:id/commit",
  permission("import"),
  permission("create"),
  handle(async (req, res) => {
    const input = validators.parse(
      Joi.object({
        previewRevision: Joi.number().integer().min(1).required(),
        selected: Joi.array()
          .min(1)
          .max(1000)
          .items(Joi.number().integer().min(2))
          .required(),
      }),
      req.body,
    );
    send(
      res,
      await imports.commit(
        validId(req.params.id),
        input.selected,
        req.user,
        input.previewRevision,
      ),
    );
  }),
);
router.post(
  "/conversions/:kind/:id",
  permission("create"),
  permission("view"),
  handle(async (req, res) => {
    domain.assert(
      ["lead", "quotation"].includes(req.params.kind),
      "Unknown conversion source",
      400,
    );
    const kind = req.params.kind;
    domain.assert(
      domain.can(
        req.user,
        `${kind === "lead" ? "leads" : "quotations"}.manage`,
      ),
      "Source conversion permission required",
      403,
    );
    const sourceRecord = `${kind}:${validId(req.params.id)}`;
    const existing = await Order.findOne({
      sourceRecord,
      ...orders.scope(req.user),
    }).lean();
    if (existing) return send(res, orders.present(existing, req.user));
    const record = await require(`../models/${kind}.model`)
      .findById(req.params.id)
      .lean();
    domain.assert(record, "Source record not found", 404);
    domain.assert(
      kind !== "quotation" || record.status === "approved",
      "Approve quotation before conversion",
      409,
    );
    const input = validators.parse(validators.create, req.body);
    const sourceItems =
      kind === "lead"
        ? [{ product: record.productId, quantity: record.quantity }]
        : record.items;
    domain.assert(
      domain.sourceItemsMatch(sourceItems, input.items),
      "Converted products and quantities must match the source",
    );
    const sourcePhone = domain.normalizePhone(
      kind === "lead" ? record.phone : record.requester.phone,
    );
    domain.assert(
      sourcePhone === domain.normalizePhone(input.customer.phone),
      "Customer phone must match source record",
    );
    send(
      res,
      orders.present(
        await orders.create(
          input,
          `conversion:${kind}:${record._id}`,
          req.user,
          { source: kind, sourceRecord },
        ),
        req.user,
      ),
      201,
    );
  }),
);
router.get(
  "/conversion-source/:kind/:id",
  permission("create"),
  handle(async (req, res) => {
    const kind = req.params.kind;
    domain.assert(
      ["lead", "quotation"].includes(kind),
      "Unknown conversion source",
      400,
    );
    domain.assert(
      domain.can(
        req.user,
        `${kind === "lead" ? "leads" : "quotations"}.manage`,
      ),
      "Source conversion permission required",
      403,
    );
    const record = await require(`../models/${kind}.model`)
      .findById(validId(req.params.id))
      .lean();
    domain.assert(record, "Source record not found", 404);
    domain.assert(
      kind !== "quotation" || record.status === "approved",
      "Approve quotation before conversion",
      409,
    );
    const items =
      kind === "lead"
        ? [
            {
              productId: record.productId,
              name: record.productName,
              quantity: record.quantity,
            },
          ]
        : record.items.map((i) => ({
            productId: i.product,
            name: i.productName,
            quantity: i.quantity,
          }));
    const customer =
      kind === "lead"
        ? { name: record.fullName, phone: record.phone, email: record.email }
        : {
            name: record.requester.fullName,
            phone: record.requester.phone,
            email: record.requester.email,
          };
    send(res, { items, customer });
  }),
);
// Operations V2 (authenticated): confirmation queue, returns, shipping,
// settlements, inventory, discounts, drafts, abandoned checkouts, views.
router.use(require("./ecommerceOperations.routes"));
module.exports = router;
