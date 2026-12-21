const mongoose = require("mongoose");
const Order = require("../../models/ecommerceOrder.model");
const Customer = require("../../models/customer.model");
const User = require("../../models/user.model");
const { Counter } = require("../../models/commerceSupport.model");
const transaction = require("./transaction");
const pricing = require("./pricing.service");
const inventory = require("./inventory.service");
const storeSettings = require("./settings.service");
const discounts = require("./discounts.service");
const dims = require("./dimensions");
const { CheckoutSession } = require("../../models/commerceOperations.model");
const {
  assert,
  hash,
  normalizePhone,
  targets,
  can,
  round,
  blocked,
  productionDone,
  WAITING_STAGES,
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
// Round-robin assignment of new public orders to the agents chosen in the
// store settings (automation.autoAssign). Staff orders stay with their author.
async function autoAssignee(session) {
  const { automation } = await storeSettings.operations();
  if (!automation?.autoAssign || !automation.assignees?.length) return undefined;
  const eligible = await User.find({ _id: { $in: automation.assignees }, $or: [{ role: "super_admin" }, { permissions: "ecommerce.view" }] })
    .select("_id").session(session).lean();
  if (!eligible.length) return undefined;
  const ids = automation.assignees.map(String).filter((id) => eligible.some((u) => String(u._id) === id));
  const turn = await Counter.findOneAndUpdate({ _id: "order-assignment" }, { $inc: { value: 1 } }, { upsert: true, new: true, session });
  return ids[(turn.value - 1) % ids.length];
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
        !calculated.discountError,
        "This discount code is not valid for this order.",
        422,
        calculated.discountError,
      );
      assert(
        calculated.quoteFingerprint === input.expectedQuote,
        "Prices or tariffs changed. Review a new quote.",
        409,
        "STALE_CHECKOUT_QUOTE",
      );
      await discounts.recordUsage(calculated.financials.discounts, session);
      const assignee = user ? user.uid : await autoAssignee(session);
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
        assignment: assignee,
        exchangeOf: context.exchangeOf,
        draftId: context.draftId,
        confirmation: { status: "PENDING" },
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
    }).then(async (created) => {
      // A public checkout left unfinished by the same phone is now recovered.
      await CheckoutSession.updateMany(
        { phone: created.customer.phone, status: { $in: ["OPEN", "CONTACTED"] } },
        { $set: { status: "RECOVERED", recoveredOrderId: created._id } },
      ).catch(() => {});
      return created;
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
  release: "assign",
  hold: "assign",
  note: "edit",
  assign: "assign",
  important: "assign",
  issue: "issue",
  resolve: "resolve",
  shipment: "ship",
  delivery: "ship",
  payment: "payment",
  restock: "inventory",
  fulfillmentStage: "fulfill",
  productionStart: "fulfill",
  productionFinish: "fulfill",
  edit: "edit",
};
// Issue types that describe a delivery exception set the detailed delivery
// state as well, so lists and filters show them without opening the order.
const ISSUE_DELIVERY_STATE = { LOST_SHIPMENT: "LOST", DAMAGED_SHIPMENT: "DAMAGED" };
const SHIPMENT_STATES = ["READY_TO_SHIP", "SHIPPED", "OUT_FOR_DELIVERY", "FAILED_DELIVERY", "RETURNING"];
// Fulfilment stages staff can set by hand, per lifecycle stage. Production
// itself keeps its dedicated start/finish actions.
const MANUAL_STAGES = {
  CONFIRMED: ["CONFIRMED", "AWAITING_STOCK"],
  PREPARING: ["PREPARING", "AWAITING_STOCK", "AWAITING_PRODUCTION", "PACKED"],
};
function pushShipmentHistory(order, status, user, data = {}) {
  order.shipment.history = [
    ...(order.shipment.history || []),
    { status, at: new Date(), actor: user?.uid, ...data },
  ].slice(-50);
}
function setStage(order, stage) {
  order.fulfillment.stage = stage;
  order.fulfillment.stageAt = new Date();
}
function syncConfirmation(order) {
  order.confirmation.status = dims.storedConfirmationOf(order);
}
// Moves the lifecycle and applies its stock, fulfilment and timestamp
// effects. Every caller validated the target with domain.targets().
async function applyTransition(order, target, input, user, session) {
  assert(
    targets(order, user).includes(target),
    "Transition unavailable for your role or current order state",
    409,
  );
  assert(
    !["CANCELLED", "RETURNING"].includes(target) || input.reason?.trim(),
    "Reason required",
  );
  const before = order.commercialStatus;
  if (target === "CONFIRMED") {
    await inventory.reserve(order, user, session);
    order.inventoryState = "RESERVED";
    order.confirmation.confirmedAt = new Date();
    order.confirmation.followUpAt = null;
    order.confirmation.claimedBy = null;
    order.confirmation.claimedAt = null;
    setStage(order, "CONFIRMED");
  }
  if (target === "CANCELLED" && order.inventoryState === "RESERVED") {
    await inventory.move(order, "RELEASE", user, session, input.reason);
    order.inventoryState = "RELEASED";
  }
  if (target === "CANCELLED") {
    order.confirmation.claimedBy = null;
    order.hold = { active: false };
  }
  if (target === "PREPARING" && !WAITING_STAGES.includes(order.fulfillment.stage)) setStage(order, "PREPARING");
  if (target === "READY_TO_SHIP") setStage(order, "READY_TO_SHIP");
  if (target === "SHIPPED") {
    assert(
      order.shipment?.agency && order.shipment?.trackingNumber,
      "Record agency and tracking reference before shipping",
    );
    await inventory.consume(order, session);
    order.inventoryState = "CONSUMED";
    order.shipment.shippedAt = new Date();
  }
  if (target === "DELIVERED") {
    order.shipment.deliveredAt = new Date();
    order.shipment.status = "DELIVERED";
    const cod = round(order.financials.total - (order.payment.paid || 0));
    if ((order.payment.method || "COD") === "COD" && cod > 0 && !order.settlement?.status)
      order.settlement = { status: "AWAITING", expected: cod, received: 0 };
  }
  if (target === "FAILED_DELIVERY") order.shipment.attempts = (order.shipment.attempts || 0) + 1;
  if (target === "RETURNING" && order.returnState === "NONE") order.returnState = "RETURNING";
  if (target === "RETURNED") {
    setStage(order, "RETURNED_AWAITING_INSPECTION");
    order.shipment.status = "RETURNED";
    // The returned shipment becomes a return record waiting for inspection,
    // unless a customer return already covers it.
    await require("./returns.service").onShipmentReturned(order, input.reason, user, session);
  }
  order.commercialStatus = target;
  syncConfirmation(order);
  return before;
}
// Lifecycle path a delivery update needs from the current stage.
function deliveryPath(order, status) {
  const goal = dims.DELIVERY_LIFECYCLE[status];
  const s = order.commercialStatus;
  if (!goal || goal === s) return [];
  if (s === "READY_TO_SHIP" && goal !== "READY_TO_SHIP") return goal === "SHIPPED" ? ["SHIPPED"] : ["SHIPPED", goal];
  return [goal];
}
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
    const extra = {};
    if (input.action === "transition") {
      await applyTransition(order, input.target, input, user, session);
      if (input.target === "DELIVERED") pushShipmentHistory(order, "DELIVERED", user);
    } else if (input.action === "delivery") {
      // One update for the detailed delivery state; it moves the lifecycle
      // when the state implies it (out for delivery, failed, delivered...).
      const status = input.deliveryStatus;
      assert(Object.hasOwn(dims.DELIVERY_LIFECYCLE, status), "Delivery status required");
      assert(
        SHIPMENT_STATES.includes(order.commercialStatus),
        "Delivery updates start once the order is ready to ship",
        409,
      );
      assert(
        status !== "RETURNING" || input.reason?.trim() || input.note?.trim(),
        "Reason required",
      );
      const path = deliveryPath(order, status);
      for (const target of path)
        await applyTransition(order, target, { reason: input.reason || input.note }, user, session);
      if (status === "AVAILABLE_FOR_PICKUP")
        assert(["SHIPPED", "FAILED_DELIVERY"].includes(order.commercialStatus), "Delivery update unavailable", 409);
      if (["LOST", "DAMAGED"].includes(status)) {
        assert(["SHIPPED", "OUT_FOR_DELIVERY", "FAILED_DELIVERY", "RETURNING"].includes(order.commercialStatus), "Delivery update unavailable", 409);
        order.issues.push({
          type: status === "LOST" ? "LOST_SHIPMENT" : "DAMAGED_SHIPMENT",
          severity: "CRITICAL",
          blocking: true,
          description: input.note,
          responsibleTeam: "logistics",
          reporter: user.uid,
          createdAt: new Date(),
        });
      }
      order.shipment.status = status;
      if (status === "RESCHEDULED") order.shipment.rescheduledFor = input.rescheduledFor || null;
      if (input.shippingCost !== undefined) order.shipment.cost = input.shippingCost;
      pushShipmentHistory(order, status, user, { note: input.note, ...(input.rescheduledFor ? { rescheduledFor: input.rescheduledFor } : {}) });
      // Cash handed to the courier on delivery, recorded in the same step.
      if (status === "DELIVERED" && input.collected) {
        assert(can(user, "ecommerce.payment"), "Payment permission required to record collection", 403);
        const due = round(order.financials.total - receivedOf(order));
        if (due > 0) order.payment.collected = round(order.payment.collected + due);
        extra.collected = due > 0 ? due : 0;
      }
      extra.path = path;
    } else if (input.action === "productionStart" || input.action === "productionFinish") {
      assert(
        order.commercialStatus === "PREPARING" &&
          order.fulfillment.requiresProduction &&
          !blocked(order),
        "Production action unavailable",
        409,
      );
      assert(
        input.action === "productionStart"
          ? ["PREPARING", "AWAITING_PRODUCTION"].includes(order.fulfillment.stage)
          : order.fulfillment.stage === "IN_PRODUCTION",
        "Invalid production stage",
        409,
      );
      setStage(order, input.action === "productionStart" ? "IN_PRODUCTION" : "PREPARED");
      if (input.action === "productionFinish") order.fulfillment.producedAt = new Date();
    } else if (input.action === "fulfillmentStage") {
      const allowed = MANUAL_STAGES[order.commercialStatus] || [];
      assert(allowed.includes(input.stage), "Fulfilment stage unavailable", 409);
      assert(input.stage !== "AWAITING_PRODUCTION" || order.fulfillment.requiresProduction, "This order does not require production", 409);
      assert(input.stage !== "PACKED" || productionDone(order), "Finish production before packing", 409);
      // Leaving a waiting stage returns to the stage's normal work.
      setStage(order, input.stage);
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
      const at = new Date();
      order.confirmation.attempts.push({
        outcome: input.outcome,
        actor: user.uid,
        at,
        note: input.note,
        followUpAt: input.followUpAt,
        ...(input.addressVerified !== undefined ? { addressVerified: input.addressVerified } : {}),
      });
      order.confirmation.followUpAt = input.followUpAt || null;
      order.confirmation.lastAttemptAt = at;
      order.confirmation.claimedBy = null;
      order.confirmation.claimedAt = null;
      syncConfirmation(order);
    } else if (input.action === "hold") {
      assert(!terminal && !order.hold?.active, "Hold unavailable", 409);
      assert(input.reason?.trim(), "Reason required");
      order.hold = { active: true, reason: input.reason, until: input.until || null, by: user.uid, at: new Date() };
    } else if (input.action === "release") {
      assert(order.hold?.active, "Order is not on hold", 409);
      order.hold = { active: false, reason: order.hold.reason, by: user.uid, at: new Date() };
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
      const state = ISSUE_DELIVERY_STATE[input.type];
      if (state && ["SHIPPED", "OUT_FOR_DELIVERY", "FAILED_DELIVERY", "RETURNING"].includes(order.commercialStatus)) {
        order.shipment.status = state;
        pushShipmentHistory(order, state, user, { note: input.note });
      }
    } else if (input.action === "resolve") {
      const issue = order.issues.id(input.issueId);
      assert(issue?.status === "OPEN", "Open issue not found", 409);
      issue.status = "RESOLVED";
      issue.resolvedBy = user.uid;
      issue.resolvedAt = new Date();
    } else if (input.action === "shipment") {
      assert(
        !terminal && SHIPMENT_STATES.includes(order.commercialStatus),
        "Shipment update unavailable",
        409,
      );
      assert(
        input.agency && input.trackingNumber,
        "Agency and tracking number required",
      );
      const previous = order.shipment?.toObject ? order.shipment.toObject() : order.shipment || {};
      order.shipment = {
        ...previous,
        ...require("./delivery.service").providerFor("manual").snapshot(input),
        ...(input.shippingCost !== undefined ? { cost: input.shippingCost } : {}),
        registeredAt: previous.registeredAt || new Date(),
      };
      if (order.commercialStatus === "READY_TO_SHIP") order.shipment.status = "AWAITING_PICKUP";
      if (!previous.trackingNumber) pushShipmentHistory(order, "REGISTERED", user, { agency: input.agency, trackingNumber: input.trackingNumber });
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
      if (input.paymentKind === "refunded") {
        assert(
          order.payment.refunded + input.amount <= received,
          "Refund exceeds received funds",
        );
        order.payment.refundDue = round(Math.max(0, (order.payment.refundDue || 0) - input.amount));
      } else {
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
      if (input.paymentKind === "refunded" && order.returnIds?.length)
        await require("./returns.service").onRefund(order, input.amount, session);
    } else if (input.action === "restock") {
      // "Inspected, everything goes back to stock" in one step. Orders with
      // return records complete their inspection (line decisions are kept on
      // the return); older returns restock the order's items directly.
      assert(
        order.commercialStatus === "RETURNED" &&
          order.inventoryState === "CONSUMED",
        "Return is not eligible for restocking",
        409,
      );
      assert(input.reason?.trim(), "Inspection/restock reason required");
      if (order.returnIds?.length) await require("./returns.service").restockAll(order, input.reason, user, session);
      else {
        await inventory.move(order, "RESTOCK", user, session, input.reason);
        order.returnState = "COMPLETED";
      }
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
      assert(!data.discountError, "This discount code is not valid for this order.", 422, data.discountError);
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
      // Discounts newly added by this edit count as used.
      const known = new Set((order.financials.discounts || []).map((d) => String(d.id)));
      await discounts.recordUsage((data.financials.discounts || []).filter((d) => !known.has(String(d.id))), session);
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
      ...extra,
      ...(previousOrder ? { previousOrder } : {}),
      before,
      after: order.commercialStatus,
    });
    order.operations.push(`${input.requestId}:${operationHash}`);
    await order.save({ session });
    return present(order.toObject(), user);
  });
}
const receivedOf = (order) => round((order.payment?.paid || 0) + (order.payment?.collected || 0) - (order.payment?.refunded || 0));
function operationAvailable(order, action, user) {
  const s = order.commercialStatus;
  const live = !["DELIVERED", "RETURNED", "CANCELLED"].includes(s);
  switch (action) {
    case "confirmation":
    case "edit":
      return s === "NEW";
    case "hold":
      return live && !order.hold?.active;
    case "release":
      return Boolean(order.hold?.active);
    case "issue":
      return live;
    case "shipment":
      return SHIPMENT_STATES.includes(s);
    case "delivery":
      return SHIPMENT_STATES.includes(s) && (s !== "READY_TO_SHIP" || Boolean(order.shipment?.trackingNumber));
    case "restock":
      return s === "RETURNED" && order.inventoryState === "CONSUMED";
    case "fulfillmentStage":
      return Boolean(MANUAL_STAGES[s]) && !(s === "PREPARING" && ["IN_PRODUCTION"].includes(order.fulfillment?.stage));
    case "productionStart":
    case "productionFinish":
      return (
        s === "PREPARING" &&
        order.fulfillment.requiresProduction &&
        !blocked(order) &&
        (action === "productionStart"
          ? ["PREPARING", "AWAITING_PRODUCTION"].includes(order.fulfillment.stage)
          : order.fulfillment.stage === "IN_PRODUCTION")
      );
    default:
      return true;
  }
}
function present(order, user) {
  const { idempotencyKey, requestHash, operations, originalData, ...safe } =
    order;
  // Analytics identifiers stay server-side; staff see the acquisition only.
  if (safe.attribution) {
    const { sessionId, visitorId, ...acquisition } = safe.attribution;
    safe.attribution = acquisition;
  }
  // Cost prices are visible to staff who handle finances or reports only.
  if (!can(user, "ecommerce.finance") && !can(user, "ecommerce.reports"))
    safe.items = (safe.items || []).map(({ unitCost, ...item }) => item);
  safe.availableActions = targets(order, user);
  safe.availableOperations = Object.entries(actionPermissions)
    .filter(([action, permission]) => can(user, `ecommerce.${permission}`) && operationAvailable(order, action, user))
    .map(([action]) => action);
  safe.dimensions = dims.dimensionsOf(order);
  safe.blocked = Boolean(blocked(order));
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
// Legacy lowercase payment filters (kept for saved links); the uppercase
// values come from dimensions.DIMENSIONS.payment.
const PAYMENT_STATUS = {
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
  pending: {
    commercialStatus: "DELIVERED",
    $expr: { $lt: [received, "$financials.total"] },
  },
};
// Africa/Algiers is UTC+1 all year.
const startOfDay = (now = new Date()) => {
  const local = new Date(now.getTime() + 3600e3);
  local.setUTCHours(0, 0, 0, 0);
  return new Date(local.getTime() - 3600e3);
};
const daysAgo = (days, now) => new Date(now.getTime() - days * 86400e3);
const hoursAgo = (hours, now) => new Date(now.getTime() - hours * 3600e3);
const notHeld = { "hold.active": { $ne: true } };
function viewClause(view, user, now = new Date(), thresholds = storeSettings.OPERATION_DEFAULTS.thresholds) {
  switch (view) {
    // Default workspace tabs.
    case "new":
      return { commercialStatus: "NEW", "confirmation.attempts.0": { $exists: false }, ...notHeld };
    case "confirming":
      return { commercialStatus: "NEW", "confirmation.attempts.0": { $exists: true }, ...notHeld };
    case "preparing":
      return { commercialStatus: { $in: ["CONFIRMED", "PREPARING"] } };
    case "inDelivery":
      return { commercialStatus: { $in: ["SHIPPED", "OUT_FOR_DELIVERY", "FAILED_DELIVERY"] } };
    case "returns":
      return dims.clause("return", "ANY");
    // Operational views.
    case "processing":
      return { commercialStatus: { $in: PROCESSING_STATES } };
    case "followUp":
      return { commercialStatus: "NEW", "confirmation.followUpAt": { $ne: null } };
    case "followUpDue":
      return { commercialStatus: "NEW", "confirmation.followUpAt": { $lte: now } };
    case "overdueConfirmation":
      return { commercialStatus: "NEW", "confirmation.attempts.0": { $exists: false }, createdAt: { $lte: hoursAgo(thresholds.confirmationHours, now) }, ...notHeld };
    case "retryDue":
      return {
        commercialStatus: "NEW",
        "confirmation.followUpAt": null,
        ...notHeld,
        $and: [
          dims.clause("confirmation", "NO_ANSWER", now),
          { $or: [{ "confirmation.lastAttemptAt": { $lte: hoursAgo(thresholds.retryHours, now) } }, { "confirmation.lastAttemptAt": { $exists: false } }] },
        ],
      };
    case "attention":
      return {
        $or: [
          { issues: { $elemMatch: { status: "OPEN" } } },
          { commercialStatus: "FAILED_DELIVERY" },
          { "hold.active": true, commercialStatus: { $nin: ["DELIVERED", "RETURNED", "CANCELLED"] } },
          { important: true, commercialStatus: { $nin: ["DELIVERED", "RETURNED", "CANCELLED"] } },
        ],
      };
    case "onHold":
      return { "hold.active": true, commercialStatus: { $nin: ["DELIVERED", "RETURNED", "CANCELLED"] } };
    case "awaitingStock":
      return { commercialStatus: { $in: ["CONFIRMED", "PREPARING"] }, "fulfillment.stage": "AWAITING_STOCK" };
    case "fulfillmentDelay":
      return {
        commercialStatus: { $in: ["CONFIRMED", "PREPARING"] },
        $or: [
          { "fulfillment.stageAt": { $lte: daysAgo(thresholds.fulfillmentDays, now) } },
          { "fulfillment.stageAt": { $exists: false }, updatedAt: { $lte: daysAgo(thresholds.fulfillmentDays, now) } },
        ],
      };
    case "unassigned":
      return { assignment: null, commercialStatus: { $nin: ["DELIVERED", "RETURNED", "CANCELLED"] } };
    case "mine":
      return { assignment: new mongoose.Types.ObjectId(String(user.uid)) };
    case "paymentPending":
      return PAYMENT_STATUS.pending;
    case "refundPending":
      return dims.clause("payment", "REFUND_PENDING");
    case "inspection":
      return { $or: [dims.clause("return", "RECEIVED"), { returnState: "INSPECTING" }] };
    case "settlementDue":
      return { $and: [dims.clause("settlement", "AWAITING"), { "shipment.deliveredAt": { $lte: daysAgo(thresholds.settlementDays, now) } }] };
    case "today":
      return { createdAt: { $gte: startOfDay(now) } };
    default:
      return null;
  }
}
const VIEWS = [
  "new", "confirming", "preparing", "inDelivery", "returns",
  "processing", "followUp", "followUpDue", "overdueConfirmation", "retryDue", "attention", "onHold", "awaitingStock",
  "fulfillmentDelay", "unassigned", "mine", "paymentPending", "refundPending", "inspection", "settlementDue", "today",
];
// Query parameter -> dimension, for list filters (comma-separated values).
const DIMENSION_PARAMS = {
  commercial: "commercial",
  confirmationStatus: "confirmation",
  fulfillmentStatus: "fulfillment",
  deliveryStatus: "delivery",
  returnStatus: "return",
  settlementStatus: "settlement",
};
const escape = (value, max = 120) =>
  String(value).trim().slice(0, max).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const anyOf = (list) => (list.length === 1 ? list[0] : { $or: list });
function filters(query, user, { omitStatus = false, thresholds, now = new Date() } = {}) {
  const clauses = [scope(user)];
  if (query.commercialStatus && !omitStatus) {
    const list = String(query.commercialStatus).split(",").filter(Boolean);
    const { STATES } = require("./domain");
    assert(list.every((s) => Object.hasOwn(STATES, s)), "Invalid status", 400);
    clauses.push({ commercialStatus: list.length === 1 ? list[0] : { $in: list } });
  }
  if (query.view && !omitStatus) {
    assert(VIEWS.includes(String(query.view)), "Invalid view", 400);
    clauses.push(viewClause(String(query.view), user, now, thresholds));
  }
  for (const [param, dimension] of Object.entries(DIMENSION_PARAMS)) {
    if (!query[param]) continue;
    const list = String(query[param]).split(",").filter(Boolean).map((value) => dims.clause(dimension, value, now));
    assert(list.length && list.every(Boolean), `Invalid ${param}`, 400);
    clauses.push(anyOf(list));
  }
  if (query.source) clauses.push({ source: String(query.source) });
  if (query.paymentStatus) {
    const list = String(query.paymentStatus).split(",").filter(Boolean).map((value) => PAYMENT_STATUS[value] || dims.clause("payment", value));
    assert(list.length && list.every(Boolean), "Invalid payment status", 400);
    clauses.push(anyOf(list));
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
  if (query.productId) {
    assert(mongoose.isValidObjectId(query.productId), "Invalid product");
    clauses.push({ "items.productId": query.productId });
  }
  if (query.stage) clauses.push({ "fulfillment.stage": String(query.stage) });
  if (query.agency) clauses.push({ "shipment.agency": { $regex: `^${escape(query.agency, 150)}$`, $options: "i" } });
  if (query.issueType) clauses.push({ issues: { $elemMatch: { status: "OPEN", type: String(query.issueType).slice(0, 100) } } });
  if (query.hold === "true") clauses.push({ "hold.active": true });
  if (query.customerId) {
    assert(mongoose.isValidObjectId(query.customerId), "Invalid customer");
    clauses.push({ customerId: query.customerId });
  }
  if (query.assignment) {
    if (query.assignment === "none") clauses.push({ assignment: null });
    else {
      assert(mongoose.isValidObjectId(query.assignment), "Invalid assignment");
      clauses.push({ assignment: query.assignment });
    }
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
/** filters() with the store's alert thresholds loaded. */
async function filtersFor(query, user, options = {}) {
  const { thresholds } = await storeSettings.operations();
  return filters(query, user, { ...options, thresholds });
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
  const { thresholds } = await storeSettings.operations();
  const now = new Date();
  const base = cast(filters(query, user, { omitStatus: true, thresholds, now }));
  const facet = { all: [{ $count: "n" }], byStatus: [{ $group: { _id: "$commercialStatus", n: { $sum: 1 } } }] };
  for (const view of VIEWS) facet[view] = [{ $match: cast(viewClause(view, user, now, thresholds)) }, { $count: "n" }];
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
  const list = await filtersFor(query, user);
  list.$and.push(after);
  if (query.confirmationOnly === "true") {
    assert(can(user, "ecommerce.confirm"), "Confirmation permission required", 403);
    list.$and.push({ commercialStatus: "NEW", "hold.active": { $ne: true }, "fulfillment.stage": { $ne: "LEGACY_UNINITIALIZED" } });
  }
  const row = await Order.findOne(list).sort(sort).select("_id orderNumber").lean();
  return row ? { id: row._id, orderNumber: row.orderNumber } : null;
}

// ------------------------------------------------------ Confirmation queue
// The next order a confirmation agent should call, claimed for them so two
// agents never call the same customer. Priority: callbacks that are due,
// then never-called orders (oldest first), then "no answer" orders whose
// retry delay has passed (fewest attempts first).
async function confirmationQueue(user, { mine = false, skip = [] } = {}) {
  assert(can(user, "ecommerce.confirm"), "Confirmation permission required", 403);
  const { thresholds } = await storeSettings.operations();
  const now = new Date();
  const me = new mongoose.Types.ObjectId(String(user.uid));
  const claimFrom = new Date(now - dims.CLAIM_MINUTES * 60000);
  const free = {
    $or: [{ "confirmation.claimedBy": null }, { "confirmation.claimedBy": me }, { "confirmation.claimedAt": { $lt: claimFrom } }],
  };
  const base = {
    $and: [
      scope(user),
      { commercialStatus: "NEW", ...notHeld },
      free,
      ...(mine ? [{ $or: [{ assignment: me }, { assignment: null }] }] : []),
      ...(skip.length ? [{ _id: { $nin: skip.filter(mongoose.isValidObjectId) } }] : []),
    ],
  };
  const tiers = [
    [{ "confirmation.followUpAt": { $lte: now } }, { "confirmation.followUpAt": 1 }],
    [{ "confirmation.attempts.0": { $exists: false } }, { createdAt: 1 }],
    [viewClause("retryDue", user, now, thresholds), { "confirmation.lastAttemptAt": 1, createdAt: 1 }],
  ];
  for (const [where, sort] of tiers) {
    const candidate = await Order.findOne({ $and: [...base.$and, where] }).sort(sort).select("_id").lean();
    if (!candidate) continue;
    // Atomic claim: lost races simply move on to the next candidate.
    const claimed = await Order.findOneAndUpdate(
      { _id: candidate._id, commercialStatus: "NEW", ...free },
      { $set: { "confirmation.claimedBy": me, "confirmation.claimedAt": now } },
      { new: true },
    ).lean();
    if (claimed) return present(claimed, user);
    return confirmationQueue(user, { mine, skip: [...skip, String(candidate._id)] });
  }
  return null;
}
async function releaseClaim(id, user) {
  await Order.updateOne(
    { _id: id, "confirmation.claimedBy": new mongoose.Types.ObjectId(String(user.uid)) },
    { $set: { "confirmation.claimedBy": null, "confirmation.claimedAt": null } },
  );
}
// Today's confirmation work: queue sizes for everyone, results for the agent.
async function confirmationStats(user) {
  const { thresholds } = await storeSettings.operations();
  const now = new Date();
  const today = startOfDay(now);
  const me = new mongoose.Types.ObjectId(String(user.uid));
  const cast = (value) => Order.find().cast(Order, value);
  const queue = await counts({}, user);
  const [mineToday] = await Order.aggregate([
    { $match: cast({ $and: [scope(user), { "events.actor": me, "events.at": { $gte: today } }] }) },
    { $project: { events: { $filter: { input: "$events", cond: { $and: [{ $eq: ["$$this.actor", me] }, { $gte: ["$$this.at", today] }] } } } } },
    { $unwind: "$events" },
    {
      $group: {
        _id: null,
        calls: { $sum: { $cond: [{ $in: ["$events.kind", ["confirmation"]] }, 1, 0] } },
        confirmed: { $sum: { $cond: [{ $and: [{ $eq: ["$events.kind", "transition"] }, { $eq: ["$events.data.target", "CONFIRMED"] }] }, 1, 0] } },
        cancelled: { $sum: { $cond: [{ $and: [{ $eq: ["$events.kind", "transition"] }, { $eq: ["$events.data.target", "CANCELLED"] }] }, 1, 0] } },
      },
    },
  ]);
  const handled = (mineToday?.confirmed || 0) + (mineToday?.cancelled || 0);
  return {
    queue: { pending: queue.new, callbacksDue: queue.followUpDue, retryDue: queue.retryDue, overdue: queue.overdueConfirmation, total: queue.byStatus.NEW || 0 },
    today: {
      calls: (mineToday?.calls || 0) + (mineToday?.confirmed || 0),
      confirmed: mineToday?.confirmed || 0,
      cancelled: mineToday?.cancelled || 0,
      confirmationRate: handled ? round(((mineToday?.confirmed || 0) / handled) * 100) : null,
    },
    thresholds: { retryHours: thresholds.retryHours, maxAttempts: thresholds.maxAttempts },
  };
}
module.exports = {
  create,
  act,
  scope,
  filters,
  filtersFor,
  viewClause,
  VIEWS,
  counts,
  next,
  sortFor,
  startOfDay,
  confirmationQueue,
  confirmationStats,
  releaseClaim,
  CONFIRMATION_OUTCOMES,
  present,
  receipt,
  allocateNumber,
};
