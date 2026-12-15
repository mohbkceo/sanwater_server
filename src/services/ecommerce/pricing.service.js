const Product = require("../../models/product.model");
const Shipping = require("../../models/shippingConfig.model");
const { calculateShipping } = require("../shipping.service");
const { InventoryItem } = require("../../models/commerceOperations.model");
const discounts = require("./discounts.service");
const { assert, priceItem, round, hash, can } = require("./domain");
// Prices a cart the same way for staff orders, drafts and public checkout:
// product offers per line, then store discounts (see discounts.service).
async function calculate(input, user, session = null) {
  const items = [];
  const unique = new Set();
  const families = new Map();
  for (const item of input.items) {
    const key = `${item.productId}:${item.variantId}`;
    assert(!unique.has(key), "Combine duplicate product/variant lines");
    unique.add(key);
    const product = await Product.findById(item.productId)
      .session(session)
      .lean();
    const line = priceItem(product, item);
    if (product?.family) families.set(String(product._id), String(product.family));
    if (item.overrideUnitPrice !== undefined) {
      assert(
        can(user, "ecommerce.overridePrice"),
        "Price override permission required",
        403,
      );
      assert(item.overrideReason?.trim(), "Price override reason required");
      line.unitPrice = item.overrideUnitPrice;
      line.overrideReason = item.overrideReason;
      line.discount = 0;
      line.lineTotal = round(item.overrideUnitPrice * item.quantity);
    }
    items.push(line);
  }
  const config = await Shipping.findById("noest").session(session).lean();
  const delivery = {
    ...calculateShipping(config, input.delivery),
    address: input.delivery.address || null,
    tariffRevision: config.revision,
  };
  // Cost snapshot for profit reporting (never sent to the public).
  const costs = await InventoryItem.find({
    $or: items.map((i) => ({ productId: i.productId, variantId: i.variantId })),
    costPrice: { $ne: null },
  }).session(session).lean();
  for (const cost of costs) {
    const line = items.find((i) => String(i.productId) === String(cost.productId) && i.variantId === cost.variantId);
    if (line && Number.isFinite(cost.costPrice)) line.unitCost = cost.costPrice;
  }
  const subtotal = round(
    items.reduce((s, i) => s + i.unitPrice * i.quantity, 0),
  );
  const lineDiscount = round(items.reduce((s, i) => s + i.discount, 0));
  const store = await discounts.evaluate({
    items,
    shippingFee: delivery.shippingFee,
    code: input.discountCode,
    channel: user ? "admin" : "online",
    families,
    session,
  });
  const discount = round(lineDiscount + store.orderDiscount);
  const shippingFee = round(delivery.shippingFee - store.shippingDiscount);
  const financials = {
    subtotal,
    discount,
    shippingFee,
    total: round(subtotal - discount + shippingFee),
    currency: "DZD",
    // Present only when a store discount applies, so existing quotes keep
    // their exact shape.
    ...(store.applied.length
      ? {
          orderDiscount: store.orderDiscount,
          shippingDiscount: store.shippingDiscount,
          shippingFeeBeforeDiscount: delivery.shippingFee,
          discounts: store.applied,
        }
      : {}),
  };
  return {
    items,
    delivery,
    financials,
    ...(store.codeError ? { discountError: store.codeError } : {}),
    quoteFingerprint: hash({ items, delivery, financials }),
  };
}
/** The quote without internal cost data, for public responses. */
function publicQuote(quote) {
  return { ...quote, items: quote.items.map(({ unitCost, ...item }) => item) };
}
module.exports = { calculate, publicQuote };
