const mongoose = require("mongoose");
const Order = require("../../models/ecommerceOrder.model");
const Customer = require("../../models/customer.model");
const User = require("../../models/user.model");
const { Counter } = require("../../models/commerceSupport.model");
const transaction = require("./transaction");
const pricing = require("./pricing.service");
const inventory = require("./inventory.service");
const storeSettings = require("./settings.service");
const {
  assert,
  hash,
  normalizePhone,
  targets,
  can,
  round,
  blocked,
} = require("./domain");
// Recorded confirmation attempts. None of them changes the commercial status:
// confirming is the CONFIRMED transition and refusing is a reasoned cancel.
const CONFIRMATION_OUTCOMES = ["NO_ANSWER", "POSTPONED", "FOLLOW_UP", "INVALID_PHONE", "REFUSED"];
function scope(user) {
  assert(can(user, "ecommerce.view"), "Order access denied", 403);
  return can(user, "ecommerce.viewAll")
    ? {}
    : { $or: [{ assignment: user.uid }, { createdBy: user.uid }] };
}
function event(order, kind, user, data) {
  order.events.push({
    kind,
    actor: user?.uid,
    at: new Date(),
    revision: order.revision,
    data,
  });
}
async function allocateNumber() {
  const year = new Date().getUTCFullYear();
  const counter = await Counter.findOneAndUpdate(
    { _id: `orders-${year}` },
    { $inc: { value: 1 } },
    { upsert: true, new: true },
  );
  return `SW-${year}-${String(counter.value).padStart(7, "0")}`;
}
async function create(input, key, user, context = {}) {
  assert(
    typeof key === "string" && /^[a-zA-Z0-9:_-]{16,200}$/.test(key),
    "Valid idempotency key required",
    400,
  );
  const source =
    context.source || (user ? "manual" : input.source || "landing");
  assert(
    user || ["landing", "storefront"].includes(source),
    "Invalid public source",
    403,
  );
  assert(
    user || !input.internalNote,
    "Internal notes require staff permission",
    403,
  );
  assert(
    user || !input.requiresProduction,
    "Manufacturing overrides require staff permission",
    403,
  );
  const idempotencyKey = `${user ? `staff:${user.uid}` : "public"}:${key}`;
  const customer = {
    name: input.customer.name.trim(),
    phone: normalizePhone(input.customer.phone),
    email: input.customer.email || null,
  };
  const requestHash = hash({
    ...input,
    customer,
    source,
    sourceRecord: context.sourceRecord,
  });
  const replay = async () => {
    const old = await Order.findOne({ idempotencyKey }).lean();
    if (old)
      assert(
        old.requestHash === requestHash,
        "Idempotency key was already used for a different request",
        409,
        'IDEMPOTENCY_CONFLICT',
      );
    return old;
  };
  const existing = await replay();
  if (existing) return existing;
  // Allocated outside transactions: rollback leaves a gap, never a reused number.
  const orderNumber = await allocateNumber();
  try {
    return await transaction(async (session) => {
      let conversionRecord;
      if (context.sourceRecord && ["lead", "quotation"].includes(source)) {
        const Model = require(`../../models/${source}.model`);
        conversionRecord = await Model.findById(
          context.sourceRecord.split(":")[1],
        )
          .session(session)
          .lean();
        assert(
          conversionRecord &&
            (source !== "quotation" || conversionRecord.status === "approved"),
          "Approved conversion source is no longer available",
          409,
        );
        assert(
          !conversionRecord.convertedOrderId,
          "Source already converted",
          409,
          "SOURCE_CONVERTED",
        );
        const sourceItems =
          source === "lead"
            ? [
                {
                  productId: conversionRecord.productId,
                  quantity: conversionRecord.quantity,
                },
              ]
            : conversionRecord.items.map((i) => ({
                productId: i.product,
                quantity: i.quantity,
              }));
        assert(
          require("./domain").sourceItemsMatch(sourceItems, input.items),
          "Conversion source products changed",
          409,
        );
        assert(
          normalizePhone(
            source === "lead"
              ? conversionRecord.phone
              : conversionRecord.requester.phone,
          ) === customer.phone,
          "Conversion source customer changed",
          409,
        );
      }
      const calculated = await pricing.calculate(input, user, session);
      assert(
        calculated.quoteFingerprint === input.expectedQuote,
        "Prices or tariffs changed. Review a new quote.",
        409,
        "STALE_CHECKOUT_QUOTE",
      );
      const person = await Customer.findOneAndUpdate(
        { phone: customer.phone },
        { $setOnInsert: { ...customer, delivery: calculated.delivery } },
        { upsert: true, new: true, session, runValidators: true },
      );
      const order = new Order({
        orderNumber,
        idempotencyKey,
        requestHash,
        source,
        customer,
        customerId: person._id,
        items: calculated.items,
        delivery: calculated.delivery,
        financials: calculated.financials,
        // `campaign` keeps its existing meaning; a landing order without one
        // takes the campaign from its trusted attribution snapshot.
        campaign: input.campaign || context.attribution?.campaign || undefined,
        attribution: context.attribution || undefined,
        externalReference: context.externalReference,
        sourceRecord: context.sourceRecord,
        originalData: context.originalData,
        legacyCreatedAt: context.legacyCreatedAt,
        createdBy: user?.uid,
        assignment: user?.uid,
        fulfillment: {
          stage: "PENDING",
          requiresProduction:
            Boolean(input.requiresProduction) ||
            calculated.items.some((i) => i.requiresProduction),
        },
        internalNotes: input.internalNote
          ? [{ content: input.internalNote, actor: user.uid, at: new Date() }]
          : [],
      });
      event(order, "CREATED", user, {
        source,
        items: calculated.items,
        delivery: calculated.delivery,
        financials: calculated.financials,
        overrides: calculated.items
          .filter((i) => i.overrideReason)
          .map((i) => ({
            sku: i.sku,
            unitPrice: i.unitPrice,
            reason: i.overrideReason,
          })),
      });
      if (conversionRecord) {
        const Model = require(`../../models/${source}.model`);
        const result = await Model.updateOne(
          {
            _id: conversionRecord._id,
            convertedOrderId: null,
            ...(source === "quotation" ? { status: "approved" } : {}),
          },
          { $set: { convertedOrderId: order._id } },
          { session },
        );
        assert(result.modifiedCount === 1, "Conversion source changed", 409);
      }
      await order.save({ session });
      return order.toObject();
    });
  } catch (error) {
    if (error.code === 11000 || error.key === "SOURCE_CONVERTED") {
      const old = await replay();
      if (old) return old;
    }
    throw error;
  }
}
const actionPermissions = {
  confirmation: "confirm",
  note: "edit",
  assign: "assign",
  important: "assign",
  issue: "issue",
  resolve: "resolve",
  shipment: "ship",
  payment: "payment",
  restock: "inventory",
  productionStart: "fulfill",
  productionFinish: "fulfill",
  edit: "edit",
};
async function act(id, input, user) {
  return transaction(async (session) => {
    const order = await Order.findOne({ _id: id, ...scope(user) }).session(
      session,
    );
    assert(order, "Order not found in your scope", 404);
    const operationHash = hash(input);
    const prior = order.operations.find((x) =>
      x.startsWith(`${input.requestId}:`),
    );
    if (prior) {
      assert(
        prior === `${input.requestId}:${operationHash}`,
        "Request ID reused with different data",
        409,
      );
      return present(order.toObject(), user);
    }
    assert(
      order.revision === input.revision,
      "Order changed. Reload before retrying.",
      409,
      "STALE_REVISION",
    );
    const permission = actionPermissions[input.action];
    if (permission)
      assert(can(user, `ecommerce.${permission}`), "Order action denied", 403);
    const terminal = ["RETURNED", "CANCELLED", "DELIVERED"].includes(
      order.commercialStatus,
    );
    const before = order.commercialStatus;
    const beforeSnapshot = input.action === "edit" ? order.toObject() : null;
    const previousOrder = beforeSnapshot
      ? {
          customer: beforeSnapshot.customer,
          items: beforeSnapshot.items,
          delivery: beforeSnapshot.delivery,
          financials: beforeSnapshot.financials,
        }
      : undefined;
    if (input.action === "transition") {
      assert(
        targets(order, user).includes(input.target),
        "Transition unavailable for your role or current order state",
        409,
      );
      assert(
        !["CANCELLED", "RETURNING"].includes(input.target) ||
          input.reason?.trim(),
        "Reason required",
      );
      if (input.target === "CONFIRMED") {
        await inventory.reserve(order, user, session);
        order.inventoryState = "RESERVED";
        order.confirmation.confirmedAt = new Date();
        order.confirmation.followUpAt = null;
        order.fulfillment.stage = "CONFIRMED";
      }
      if (input.target === "CANCELLED" && order.inventoryState === "RESERVED") {
        await inventory.move(order, "RELEASE", user, session, input.reason);
        order.inventoryState = "RELEASED";
      }
      if (input.target === "PREPARING") order.fulfillment.stage = "PREPARING";
      if (input.target === "READY_TO_SHIP")
        order.fulfillment.stage = "READY_TO_SHIP";
      if (input.target === "SHIPPED") {
        assert(
          order.shipment?.agency && order.shipment?.trackingNumber,
          "Record agency and tracking reference before shipping",
        );
        await inventory.consume(order, session);
        order.inventoryState = "CONSUMED";
      }
      if (input.target === "RETURNED")
        order.fulfillment.stage = "RETURNED_AWAITING_INSPECTION";
      order.commercialStatus = input.target;
    } else if (
      input.action === "productionStart" ||
      input.action === "productionFinish"
    ) {
      assert(
        order.commercialStatus === "PREPARING" &&
          order.fulfillment.requiresProduction &&
          !blocked(order),
        "Production action unavailable",
        409,
      );
      assert(
        order.fulfillment.stage ===
          (input.action === "productionStart" ? "PREPARING" : "IN_PRODUCTION"),
        "Invalid production stage",
        409,
      );
      order.fulfillment.stage =
        input.action === "productionStart" ? "IN_PRODUCTION" : "PREPARED";
    } else if (input.action === "confirmation") {
      assert(order.commercialStatus === "NEW", "Confirmation is closed", 409);
      assert(
        CONFIRMATION_OUTCOMES.includes(input.outcome),
        "Confirmation outcome required",
      );
      assert(
        input.outcome !== "POSTPONED" || input.followUpAt,
        "Follow-up date required",
      );
      order.confirmation.attempts.push({
        outcome: input.outcome,
        actor: user.uid,
        at: new Date(),
        note: input.note,
        followUpAt: input.followUpAt,
      });
      order.confirmation.followUpAt = input.followUpAt || null;
    } else if (input.action === "note") {
      assert(input.note?.trim(), "Note required");
      order.internalNotes.push({
        content: input.note,
        actor: user.uid,
        at: new Date(),
      });
    } else if (input.action === "assign") {
      assert(
        input.assignment === null ||
          (input.assignment &&
            (await User.exists({
              _id: input.assignment,
              role: { $in: ["admin", "super_admin"] },
            }).session(session))),
        "Valid employee required",
      );
      order.assignment = input.assignment;
    } else if (input.action === "important") {
      assert(typeof input.important === "boolean", "Important flag required");
      order.important = input.important;
    } else if (input.action === "issue") {
      assert(
        !terminal && input.type && input.severity,
        "Issue type and severity required on an active order",
      );
      order.issues.push({
        type: input.type,
        severity: input.severity,
        blocking: input.blocking || input.severity === "CRITICAL",
        description: input.note,
        responsibleTeam: input.responsibleTeam,
        reporter: user.uid,
        createdAt: new Date(),
      });
    } else if (input.action === "resolve") {
      const issue = order.issues.id(input.issueId);
      assert(issue?.status === "OPEN", "Open issue not found", 409);
      issue.status = "RESOLVED";
      issue.resolvedBy = user.uid;
      issue.resolvedAt = new Date();
    } else if (input.action === "shipment") {
      assert(
        !terminal &&
          [
            "READY_TO_SHIP",
            "SHIPPED",
            "OUT_FOR_DELIVERY",
            "FAILED_DELIVERY",
            "RETURNING",
          ].includes(order.commercialStatus),
        "Shipment update unavailable",
        409,
      );
      assert(
        input.agency && input.trackingNumber,
        "Agency and tracking number required",
      );
      order.shipment = require("./delivery.service")
        .providerFor("manual")
        .snapshot(input);
    } else if (input.action === "payment") {
      assert(
        input.amount > 0 &&
          ["paid", "collected", "refunded"].includes(input.paymentKind),
        "Payment amount and kind required",
      );
      assert(
        !["CANCELLED", "RETURNED"].includes(order.commercialStatus) ||
          input.paymentKind === "refunded",
        "Only refunds are allowed on cancelled or returned orders",
        409,
      );
      const received = round(order.payment.paid + order.payment.collected);
      if (input.paymentKind === "refunded")
        assert(
          order.payment.refunded + input.amount <= received,
          "Refund exceeds received funds",
        );
      else {
        assert(
          received - order.payment.refunded + input.amount <=
            order.financials.total,
          "Payment exceeds balance",
        );
        assert(
          (await storeSettings.partialPaymentsEnabled()) ||
            round(received - order.payment.refunded + input.amount) ===
              order.financials.total,
          "Partial payments are disabled",
        );
      }
      order.payment[input.paymentKind] = round(
        order.payment[input.paymentKind] + input.amount,
      );
    } else if (input.action === "restock") {
      assert(
        order.commercialStatus === "RETURNED" &&
          order.inventoryState === "CONSUMED",
        "Return is not eligible for restocking",
        409,
      );
      assert(input.reason?.trim(), "Inspection/restock reason required");
      await inventory.move(order, "RESTOCK", user, session, input.reason);
      order.inventoryState = "RESTOCKED";
    } else if (input.action === "edit") {
      assert(
        order.commercialStatus === "NEW",
        "Only unconfirmed orders may be edited",
        409,
      );
      assert(input.order, "Order details required");
      const next = input.order;
      const data = await pricing.calculate(next, user, session);
      assert(
        data.quoteFingerprint === next.expectedQuote,
        "Review updated prices",
        409,
      );
      assert(
        data.financials.total >=
          order.payment.paid + order.payment.collected - order.payment.refunded,
        "Edited total cannot be less than received funds",
        409,
      );
      const phone = normalizePhone(next.customer.phone);
      const customer = await Customer.findOneAndUpdate(
        { phone },
        {
          $setOnInsert: {
            name: next.customer.name,
            phone,
            email: next.customer.email,
          },
        },
        { upsert: true, new: true, session },
      );
      order.customerId = customer._id;
      order.customer = { ...next.customer, phone };
      order.items = data.items;
      order.delivery = data.delivery;
      order.financials = data.financials;
      order.fulfillment.requiresProduction =
        Boolean(next.requiresProduction) ||
        data.items.some((i) => i.requiresProduction);
      order.fulfillment.stage = "PENDING";
    }
    order.revision += 1;
    event(order, input.action, user, {
      ...input,
      ...(previousOrder ? { previousOrder } : {}),
      before,
      after: order.commercialStatus,
    });
    order.operations.push(`${input.requestId}:${operationHash}`);
    await order.save({ session });
    return present(order.toObject(), user);
  });
}
function present(order, user) {
  const { idempotencyKey, requestHash, operations, originalData, ...safe } =
    order;
  // Analytics identifiers stay server-side; staff see the acquisition only.
  if (safe.attribution) {
    const { sessionId, visitorId, ...acquisition } = safe.attribution;
    safe.attribution = acquisition;
  }
  safe.availableActions = targets(order, user);
  safe.availableOperations = Object.entries(actionPermissions)
    .filter(([action, permission]) => {
      if (!can(user, `ecommerce.${permission}`)) return false;
      if (["confirmation", "edit"].includes(action))
        return order.commercialStatus === "NEW";
      if (action === "issue")
        return !["DELIVERED", "RETURNED", "CANCELLED"].includes(
          order.commercialStatus,
        );
      if (action === "shipment")
        return [
          "READY_TO_SHIP",
          "SHIPPED",
          "OUT_FOR_DELIVERY",
          "FAILED_DELIVERY",
          "RETURNING",
        ].includes(order.commercialStatus);
      if (action === "restock")
        return (
          order.commercialStatus === "RETURNED" &&
          order.inventoryState === "CONSUMED"
        );
      if (action === "productionStart" || action === "productionFinish")
        return (
          order.commercialStatus === "PREPARING" &&
          order.fulfillment.requiresProduction &&
          !blocked(order) &&
          order.fulfillment.stage ===
            (action === "productionStart" ? "PREPARING" : "IN_PRODUCTION")
        );
      return true;
    })
    .map(([action]) => action);
  safe.amountDue = ["CANCELLED", "RETURNED"].includes(order.commercialStatus)
    ? 0
    : order.financials.total;
  safe.outstandingBalance = round(
    Math.max(
      0,
      safe.amountDue -
        order.payment.paid -
        order.payment.collected +
        order.payment.refunded,
    ),
  );
  return safe;
}
function receipt(order) {
  return {
    orderNumber: order.orderNumber,
    commercialStatus: order.commercialStatus,
    financials: order.financials,
  };
}
// Administrative views derived from the persisted dimensions. "processing" is
// an aggregate of active fulfilment states, never a stored commercial status.
const PROCESSING_STATES = ["CONFIRMED", "PREPARING", "READY_TO_SHIP"];
const received = {
  $subtract: [
    { $add: [{ $ifNull: ["$payment.paid", 0] }, { $ifNull: ["$payment.collected", 0] }] },
    { $ifNull: ["$payment.refunded", 0] },
  ],
};
const PAYMENT_STATUS = {
  // Nothing received yet on a live order.
  unpaid: {
    commercialStatus: { $nin: ["CANCELLED", "RETURNED"] },
    $expr: { $lte: [received, 0] },
  },
  partial: {
    commercialStatus: { $nin: ["CANCELLED", "RETURNED"] },
    $expr: { $and: [{ $gt: [received, 0] }, { $lt: [received, "$financials.total"] }] },
  },
  paid: { $expr: { $gte: [received, "$financials.total"] } },
  refunded: { "payment.refunded": { $gt: 0 } },
  // Delivered (cash on delivery) but not yet fully collected or recorded.
  pending: {
    commercialStatus: "DELIVERED",
    $expr: { $lt: [received, "$financials.total"] },
  },
};
function viewClause(view, user, now = new Date()) {
  switch (view) {
    case "processing":
      return { commercialStatus: { $in: PROCESSING_STATES } };
    case "followUp":
      return { commercialStatus: "NEW", "confirmation.followUpAt": { $ne: null } };
    case "followUpDue":
      return { commercialStatus: "NEW", "confirmation.followUpAt": { $lte: now } };
    case "attention":
      return {
        $or: [
          { issues: { $elemMatch: { status: "OPEN" } } },
          { commercialStatus: "FAILED_DELIVERY" },
          { important: true, commercialStatus: { $nin: ["DELIVERED", "RETURNED", "CANCELLED"] } },
        ],
      };
    case "unassigned":
      return { assignment: null, commercialStatus: { $nin: ["DELIVERED", "RETURNED", "CANCELLED"] } };
    case "mine":
      return { assignment: new mongoose.Types.ObjectId(String(user.uid)) };
    case "paymentPending":
      return PAYMENT_STATUS.pending;
    default:
      return null;
  }
}
const VIEWS = ["processing", "followUp", "followUpDue", "attention", "unassigned", "mine", "paymentPending"];
const escape = (value, max = 120) =>
  String(value).trim().slice(0, max).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function filters(query, user, { omitStatus = false } = {}) {
  const clauses = [scope(user)];
  if (query.commercialStatus && !omitStatus) {
    const list = String(query.commercialStatus).split(",").filter(Boolean);
    const { STATES } = require("./domain");
    assert(list.every((s) => Object.hasOwn(STATES, s)), "Invalid status", 400);
    clauses.push({ commercialStatus: list.length === 1 ? list[0] : { $in: list } });
  }
  if (query.view && !omitStatus) {
    assert(VIEWS.includes(String(query.view)), "Invalid view", 400);
    clauses.push(viewClause(String(query.view), user));
  }
  if (query.source) clauses.push({ source: String(query.source) });
  if (query.paymentStatus) {
    const clause = PAYMENT_STATUS[String(query.paymentStatus)];
    assert(clause, "Invalid payment status", 400);
    clauses.push(clause);
  }
  if (query.deliveryType) {
    assert(["home", "stopDesk"].includes(String(query.deliveryType)), "Invalid delivery type", 400);
    clauses.push({ "delivery.deliveryType": String(query.deliveryType) });
  }
  if (query.wilaya) {
    const value = String(query.wilaya).trim().slice(0, 60);
    clauses.push({ $or: [{ "delivery.wilayaCode": value }, { "delivery.wilayaName": { $regex: `^${escape(value, 60)}$`, $options: "i" } }] });
  }
  if (query.commune) {
    const value = String(query.commune).trim().slice(0, 80);
    clauses.push({ $or: [{ "delivery.communeCode": value }, { "delivery.communeName": { $regex: escape(value, 80), $options: "i" } }] });
  }
  if (query.product) {
    const term = escape(query.product, 100);
    clauses.push({ $or: [{ "items.name": { $regex: term, $options: "i" } }, { "items.sku": { $regex: term, $options: "i" } }] });
  }
  if (query.stage) clauses.push({ "fulfillment.stage": String(query.stage) });
  if (query.assignment) {
    assert(mongoose.isValidObjectId(query.assignment), "Invalid assignment");
    clauses.push({ assignment: query.assignment });
  }
  const exact = (value) => String(value).trim().slice(0, 160);
  if (query.acquisitionSource)
    clauses.push({ "attribution.source": exact(query.acquisitionSource) });
  if (query.channel) clauses.push({ "attribution.channel": exact(query.channel) });
  if (query.campaign) {
    const campaign = exact(query.campaign);
    clauses.push({ $or: [{ "attribution.campaign": campaign }, { campaign }] });
  }
  if (query.important === "true") clauses.push({ important: true });
  if (query.issues === "true")
    clauses.push({ issues: { $elemMatch: { status: "OPEN" } } });
  if (query.from || query.to) {
    const range = {};
    if (query.from) {
      assert(!isNaN(Date.parse(query.from)), "Invalid date");
      range.$gte = new Date(query.from);
    }
    if (query.to) {
      assert(!isNaN(Date.parse(query.to)), "Invalid date");
      range.$lte = new Date(
        query.to.length === 10 ? `${query.to}T23:59:59.999Z` : query.to,
      );
    }
    clauses.push({ createdAt: range });
  }
  if (query.search) {
    const term = String(query.search)
      .slice(0, 120)
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const alternatives = ["orderNumber", "customer.name", "customer.phone", "shipment.trackingNumber", "items.sku"].map(
      (key) => ({ [key]: { $regex: term, $options: "i" } }),
    );
    // "0550 12 34 56" and "+213550123456" both find the stored +213 form.
    const digits = String(query.search).replace(/\D/g, "");
    if (digits.length >= 4 && digits.length < 9)
      alternatives.push({ "customer.phone": { $regex: digits.replace(/^0/, "") } });
    try {
      alternatives.push({ "customer.phone": normalizePhone(query.search) });
    } catch {
      /* Name/reference search. */
    }
    clauses.push({ $or: alternatives });
  }
  return { $and: clauses };
}
const SORTS = {
  newest: { createdAt: -1, _id: -1 },
  oldest: { createdAt: 1, _id: 1 },
  totalDesc: { "financials.total": -1, _id: -1 },
  totalAsc: { "financials.total": 1, _id: 1 },
};
const sortFor = (value) => SORTS[value] || SORTS.newest;
// Counts for every status tab and operational view, computed under the same
// scope and secondary filters as the list (status and view excluded).
async function counts(query, user) {
  // Aggregation does not cast ids the way find() does.
  const cast = (value) => Order.find().cast(Order, value);
  const base = cast(filters(query, user, { omitStatus: true }));
  const facet = { all: [{ $count: "n" }], byStatus: [{ $group: { _id: "$commercialStatus", n: { $sum: 1 } } }] };
  const now = new Date();
  for (const view of VIEWS) facet[view] = [{ $match: cast(viewClause(view, user, now)) }, { $count: "n" }];
  const [result] = await Order.aggregate([{ $match: base }, { $facet: facet }]);
  const out = { all: result.all[0]?.n || 0, byStatus: {} };
  for (const row of result.byStatus) out.byStatus[row._id] = row.n;
  for (const view of VIEWS) out[view] = result[view][0]?.n || 0;
  return out;
}
// The order that follows `id` in the list defined by `query`, so staff can
// work through a filtered queue without returning to the list.
async function next(id, query, user) {
  const current = await Order.findOne({ _id: id, ...scope(user) }).select("createdAt financials.total").lean();
  assert(current, "Order not found in your scope", 404);
  const sort = sortFor(query.sort);
  const [[field, direction]] = Object.entries(sort);
  const value = field === "createdAt" ? current.createdAt : current.financials?.total ?? 0;
  const op = direction === -1 ? "$lt" : "$gt";
  const after = {
    $or: [{ [field]: { [op]: value } }, { [field]: value, _id: { [op]: current._id } }],
  };
  const list = filters(query, user);
  list.$and.push(after);
  const row = await Order.findOne(list).sort(sort).select("_id orderNumber").lean();
  return row ? { id: row._id, orderNumber: row.orderNumber } : null;
}
module.exports = {
  create,
  act,
  scope,
  filters,
  counts,
  next,
  sortFor,
  CONFIRMATION_OUTCOMES,
  present,
  receipt,
  allocateNumber,
};
