const Product = require("../../models/product.model");
const { StockMovement } = require("../../models/commerceSupport.model");
const { assert } = require("./domain");
async function move(order, kind, user, session, reason) {
  for (const item of order.items.filter((i) => i.trackStock)) {
    const reserve = kind === "RESERVE";
    const record = await Product.findById(item.productId).select('variantSchemaVersion').session(session).lean();
    const structured = record?.variantSchemaVersion === 2;
    const result = await Product.updateOne(
      {
        _id: item.productId,
        ...(reserve ? { isActive: true, "commerce.published": true } : {}),
        "commerce.variants": {
          $elemMatch: {
            id: item.variantId,
            trackStock: true,
            ...(reserve
              ? { enabled: true, quantity: { $gte: item.quantity } }
              : {}),
          },
        },
      },
      {
        $inc: {
          "commerce.variants.$.quantity": reserve
            ? -item.quantity
            : item.quantity,
          "commerce.revision": 1,
          catalogRevision: 1,
          ...(structured ? { 'variantsV2.$[variant].stockQuantity': reserve ? -item.quantity : item.quantity } : {}),
          ...(kind === "RESTOCK"
            ? {}
            : {
                "commerce.reservedUnits": reserve
                  ? item.quantity
                  : -item.quantity,
              }),
        },
      },
      { session, ...(structured ? { arrayFilters: [{ 'variant.id': item.variantId }] } : {}) },
    );
    assert(
      result.modifiedCount === 1,
      reserve
        ? "Insufficient stock or unavailable variant"
        : "Inventory variant missing; manual reconciliation required",
      409,
      "OUT_OF_STOCK",
    );
    await StockMovement.create(
      [
        {
          productId: item.productId,
          variantId: item.variantId,
          orderId: order._id,
          quantity: reserve ? -item.quantity : item.quantity,
          kind,
          reason,
          actor: user.uid,
        },
      ],
      { session },
    );
  }
}
async function consume(order, session) {
  for (const item of order.items.filter((i) => i.trackStock)) {
    const result = await Product.updateOne(
      {
        _id: item.productId,
        "commerce.reservedUnits": { $gte: item.quantity },
      },
      {
        $inc: {
          "commerce.reservedUnits": -item.quantity,
          "commerce.revision": 1,
        },
      },
      { session },
    );
    assert(
      result.modifiedCount === 1,
      "Reserved inventory requires reconciliation",
      409,
    );
  }
}
async function reserve(order, user, session) {
  for (const item of order.items) {
    const product = await Product.findById(item.productId).session(session).lean();
    const variant = product?.commerce?.variants?.find(v => v.id === item.variantId);
    assert(product?.isActive && product.commerce?.published && ['ecommerce', 'both'].includes(product.salesMode) && variant?.enabled, 'Product or variant is no longer available', 409);
    // Operational tracking follows current configuration; commercial snapshots stay intact.
    item.trackStock = Boolean(variant.trackStock);
    if (!item.trackStock) {
      // Serialize confirmation against a concurrent switch to stock tracking.
      const locked = await Product.updateOne({ _id: product._id, 'commerce.variants': { $elemMatch: { id: item.variantId, trackStock: false, enabled: true } } }, { $inc: { 'commerce.revision': 1 } }, { session });
      assert(locked.modifiedCount === 1, 'Inventory configuration changed. Retry confirmation.', 409);
    }
  }
  await move(order, 'RESERVE', user, session);
}
// ---------------------------------------------------------------------------
// Stock adjustments, return decisions and inventory overview. Sellable stock
// is the variant quantity; quarantined/damaged units live on the inventory
// item and are never sold. Every change writes a StockMovement with its actor.
const { InventoryItem } = require("../../models/commerceOperations.model");
const Order = require("../../models/ecommerceOrder.model");
const ADJUST_CODES = ["RECEIVED", "COUNT", "CORRECTION", "DAMAGED", "LOST", "THEFT", "PRODUCTION", "RETURN", "OTHER"];
const BUCKETS = ["quarantined", "damaged"];

/** Adds `delta` sellable units to a tracked variant; refuses negative stock. */
async function changeSellable({ productId, variantId, delta }, session) {
  const record = await Product.findById(productId).select("variantSchemaVersion commerce.variants").session(session).lean();
  const variant = record?.commerce?.variants?.find((v) => v.id === variantId);
  assert(variant, "Variant not found", 404);
  assert(variant.trackStock, "Turn on stock tracking for this variant first", 409, "STOCK_NOT_TRACKED");
  const structured = record.variantSchemaVersion === 2;
  const result = await Product.updateOne(
    {
      _id: productId,
      "commerce.variants": { $elemMatch: { id: variantId, trackStock: true, ...(delta < 0 ? { quantity: { $gte: -delta } } : {}) } },
    },
    {
      $inc: {
        "commerce.variants.$.quantity": delta,
        "commerce.revision": 1,
        catalogRevision: 1,
        ...(structured ? { "variantsV2.$[variant].stockQuantity": delta } : {}),
      },
    },
    { session, ...(structured ? { arrayFilters: [{ "variant.id": variantId }] } : {}) },
  );
  assert(result.modifiedCount === 1, "Stock cannot go below zero", 409, "NEGATIVE_STOCK");
  return variant.quantity + delta;
}
async function changeBucket({ productId, variantId, bucket, delta }, user, session) {
  assert(BUCKETS.includes(bucket), "Unknown stock bucket");
  if (delta < 0) {
    const result = await InventoryItem.updateOne({ productId, variantId, [bucket]: { $gte: -delta } }, { $inc: { [bucket]: delta }, $set: { updatedBy: user.uid } }, { session });
    assert(result.modifiedCount === 1, "Not enough units in this bucket", 409, "NEGATIVE_STOCK");
  } else {
    await InventoryItem.updateOne({ productId, variantId }, { $inc: { [bucket]: delta }, $set: { updatedBy: user.uid } }, { upsert: true, session });
  }
}
const movement = (data, user, session) => StockMovement.create([{ ...data, actor: user.uid }], { session });

/**
 * Manual adjustment of one variant. `mode` "delta" adds/removes units, "set"
 * makes the sellable quantity equal to `value` (stock count). Optionally
 * moves units between sellable stock and the quarantine/damaged buckets.
 */
async function adjust({ productId, variantId, mode = "delta", value, code, note, bucket, target = "sellable" }, user, session) {
  assert(ADJUST_CODES.includes(code), "Adjustment reason required");
  assert(Number.isInteger(value), "Whole units required");
  const record = await Product.findById(productId).select("commerce.variants name").session(session).lean();
  const variant = record?.commerce?.variants?.find((v) => v.id === variantId);
  assert(variant, "Variant not found", 404);
  if (target !== "sellable") {
    // Bucket counts (quarantine, damaged) adjusted directly.
    const item = await InventoryItem.findOne({ productId, variantId }).session(session).lean();
    const delta = mode === "set" ? value - (item?.[target] || 0) : value;
    if (!delta) return null;
    await changeBucket({ productId, variantId, bucket: target, delta }, user, session);
    await movement({ productId, variantId, quantity: 0, units: delta, bucket: target, kind: "ADJUST", code, reason: note }, user, session);
    return delta;
  }
  const delta = mode === "set" ? value - variant.quantity : value;
  if (!delta) return null;
  await changeSellable({ productId, variantId, delta }, session);
  // Units leaving sellable stock as damaged/quarantined are kept there.
  if (delta < 0 && bucket) await changeBucket({ productId, variantId, bucket, delta: -delta }, user, session);
  await movement({ productId, variantId, quantity: delta, kind: "ADJUST", code, reason: note, ...(delta < 0 && bucket ? { bucket, units: -delta } : {}) }, user, session);
  return delta;
}

/** Applies return inspection decisions line by line. */
async function applyReturnDecisions(ret, order, user, session) {
  for (const line of ret.lines) {
    const units = line.decidedQuantity ?? line.quantity;
    if (!units || line.decision === "PENDING") continue;
    const ref = { productId: line.productId, variantId: line.variantId, orderId: order._id, returnId: ret._id, reason: `Return ${ret.number}` };
    if (line.decision === "RESTOCK") {
      if (line.trackStock) {
        await changeSellable({ productId: line.productId, variantId: line.variantId, delta: units }, session);
        await movement({ ...ref, quantity: units, kind: "RESTOCK" }, user, session);
      } else await movement({ ...ref, quantity: 0, units, kind: "RESTOCK" }, user, session);
    } else if (line.decision === "QUARANTINE" || line.decision === "DAMAGED") {
      const bucket = line.decision === "QUARANTINE" ? "quarantined" : "damaged";
      await changeBucket({ productId: line.productId, variantId: line.variantId, bucket, delta: units }, user, session);
      await movement({ ...ref, quantity: 0, units, bucket, kind: line.decision }, user, session);
    } else if (line.decision === "DISCARD") {
      await movement({ ...ref, quantity: 0, units, bucket: "discarded", kind: "DISCARD" }, user, session);
    }
  }
}

/**
 * Inventory overview for tracked and untracked variants of products sold
 * online: available (sellable), reserved by confirmed orders, physical,
 * incoming, quarantined, damaged, sold and returned units.
 */
async function overview({ search, status, page = 1, limit = 50, productId } = {}, thresholds) {
  const filter = { salesMode: { $in: ["ecommerce", "both"] }, "commerce.variants.0": { $exists: true } };
  if (productId) filter._id = productId;
  if (search) {
    const term = String(search).slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = [{ name: { $regex: term, $options: "i" } }, { productId: { $regex: term, $options: "i" } }, { "commerce.variants.sku": { $regex: term, $options: "i" } }];
  }
  const products = await Product.find(filter).select("name productId gallery isActive commerce.published commerce.variants").sort({ name: 1 }).lean();
  const ids = products.map((p) => p._id);
  const [items, reserved, sold] = await Promise.all([
    InventoryItem.find({ productId: { $in: ids } }).lean(),
    Order.aggregate([
      { $match: { inventoryState: "RESERVED", "items.productId": { $in: ids } } },
      { $unwind: "$items" },
      { $match: { "items.trackStock": true, "items.productId": { $in: ids } } },
      { $group: { _id: { p: "$items.productId", v: "$items.variantId" }, units: { $sum: "$items.quantity" } } },
    ]),
    StockMovement.aggregate([
      { $match: { productId: { $in: ids }, kind: { $in: ["RESERVE", "RELEASE", "RESTOCK"] } } },
      { $group: { _id: { p: "$productId", v: "$variantId", k: "$kind" }, units: { $sum: { $cond: [{ $eq: ["$quantity", 0] }, "$units", "$quantity"] } } } },
    ]),
  ]);
  const key = (p, v) => `${p}:${v}`;
  const itemBy = new Map(items.map((i) => [key(i.productId, i.variantId), i]));
  const reservedBy = new Map(reserved.map((r) => [key(r._id.p, r._id.v), r.units]));
  const movedBy = new Map();
  for (const row of sold) {
    const k = key(row._id.p, row._id.v);
    const m = movedBy.get(k) || { reserved: 0, released: 0, restocked: 0 };
    if (row._id.k === "RESERVE") m.reserved += -row.units;
    if (row._id.k === "RELEASE") m.released += row.units;
    if (row._id.k === "RESTOCK") m.restocked += row.units;
    movedBy.set(k, m);
  }
  const rows = [];
  for (const p of products)
    for (const v of p.commerce.variants) {
      const k = key(p._id, v.id);
      const item = itemBy.get(k) || {};
      const threshold = item.lowStockThreshold ?? thresholds.lowStock;
      const held = reservedBy.get(k) || 0;
      const moved = movedBy.get(k) || { reserved: 0, released: 0, restocked: 0 };
      const state = !v.trackStock ? "UNTRACKED" : v.quantity <= 0 ? "OUT_OF_STOCK" : v.quantity <= threshold ? "LOW_STOCK" : "IN_STOCK";
      rows.push({
        productId: p._id,
        productName: p.name,
        productCode: p.productId,
        image: v.image || p.gallery?.[0] || "",
        published: Boolean(p.isActive && p.commerce?.published),
        variantId: v.id,
        sku: v.sku,
        options: v.options || {},
        enabled: v.enabled,
        trackStock: v.trackStock,
        available: v.quantity,
        reserved: held,
        physical: v.quantity + held,
        incoming: item.incoming || 0,
        quarantined: item.quarantined || 0,
        damaged: item.damaged || 0,
        // Units that left with orders (confirmed and not released).
        sold: Math.max(0, moved.reserved - moved.released - held),
        returned: moved.restocked,
        lowStockThreshold: item.lowStockThreshold ?? null,
        threshold,
        costPrice: item.costPrice ?? null,
        compareAtPrice: item.compareAtPrice ?? null,
        price: v.price,
        state,
      });
    }
  const totals = {
    variants: rows.length,
    tracked: rows.filter((r) => r.trackStock).length,
    lowStock: rows.filter((r) => r.state === "LOW_STOCK").length,
    outOfStock: rows.filter((r) => r.state === "OUT_OF_STOCK").length,
    available: rows.reduce((s, r) => s + (r.trackStock ? r.available : 0), 0),
    reserved: rows.reduce((s, r) => s + r.reserved, 0),
    quarantined: rows.reduce((s, r) => s + r.quarantined, 0),
    damaged: rows.reduce((s, r) => s + r.damaged, 0),
    stockValue: rows.every((r) => !r.trackStock || r.costPrice != null)
      ? rows.reduce((s, r) => s + (r.trackStock ? r.physical * (r.costPrice || 0) : 0), 0)
      : null,
  };
  const filtered = status ? rows.filter((r) => r.state === status || (status === "ATTENTION" && ["LOW_STOCK", "OUT_OF_STOCK"].includes(r.state))) : rows;
  const start = (page - 1) * limit;
  return { rows: filtered.slice(start, start + limit), count: filtered.length, totals, page, limit };
}

async function movements({ productId, variantId, page = 1, limit = 50 }) {
  const filter = { ...(productId ? { productId } : {}), ...(variantId ? { variantId } : {}) };
  const [rows, count] = await Promise.all([
    StockMovement.find(filter).sort({ at: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    StockMovement.countDocuments(filter),
  ]);
  return { rows, count, page, limit };
}

module.exports = { move, consume, reserve, adjust, changeSellable, changeBucket, applyReturnDecisions, overview, movements, ADJUST_CODES };
