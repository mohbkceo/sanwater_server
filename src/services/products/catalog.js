const Product = require("../../models/product.model");
const {
  validateVariants,
  legacyProjection,
  commerceProjection,
  readiness,
  summary,
} = require("./variants");
const Exception = require("../../utils/CostumeException");
const conflict = (message) => {
  throw new Exception(message, 409, "STALE_REVISION");
};
const plain = (doc) => (doc?.toObject ? doc.toObject() : doc);
function prepare(input, previous = {}) {
  const before = plain(previous);
  const data = { ...input };
  delete data.catalogRevision;
  // The product editor and bulk actions state the sales channel explicitly
  // ("catalog" or "ecommerce"). The legacy flag follows it so the two fields
  // cannot disagree on records saved from now on.
  if (input.salesMode !== undefined)
    data.isEcommerce = input.salesMode === "ecommerce";
  if (input.prices) data.prices = { ...before.prices, ...input.prices };
  if (
    input.gallery &&
    before.variantSchemaVersion !== 2 &&
    before.commerce?.variants?.some(
      (v) => v.image && !input.gallery.includes(v.image),
    )
  )
    throw new Exception(
      "Convert existing variants before removing an assigned image.",
      422,
      "INVALID_VARIANTS",
    );
  const structured = [
    "variantOptions",
    "variantsV2",
    "variantSchemaVersion",
  ].some((key) => key in input);
  if (
    before.variantSchemaVersion === 2 &&
    input.productVariants &&
    !structured
  ) {
    throw new Exception(
      "Edit variants through the structured variant builder.",
      409,
      "VARIANTS_V2_REQUIRED",
    );
  }
  if (structured) {
    if (
      input.variantSchemaVersion !== 2 ||
      !input.variantOptions ||
      !input.variantsV2
    )
      throw new Exception(
        "Send the complete structured variant configuration.",
        422,
        "INVALID_VARIANTS",
      );
    if ((before.commerce?.reservedUnits || 0) > 0)
      conflict(
        "Inventory is reserved by an order. Finish or cancel it before changing variant configuration.",
      );
    validateVariants(
      input.variantOptions,
      input.variantsV2,
      input.gallery || before.gallery || [],
    );
    const prior = new Map((before.variantsV2 || []).map((v) => [v.id, v]));
    const { combinationKey } = require("./variants");
    const existingCombinations = new Map(
      (before.variantsV2 || []).map((v) => [
        combinationKey(v.selections),
        v.id,
      ]),
    );
    for (const variant of input.variantsV2) {
      const old = prior.get(variant.id);
      if (
        old &&
        combinationKey(old.selections) !== combinationKey(variant.selections)
      )
        throw new Exception(
          "An existing variant identity cannot be reassigned to a different combination.",
          422,
          "INVALID_VARIANTS",
        );
      if (
        existingCombinations.has(combinationKey(variant.selections)) &&
        existingCombinations.get(combinationKey(variant.selections)) !==
          variant.id
      )
        throw new Exception(
          "Preserve the identity of an unchanged combination.",
          422,
          "INVALID_VARIANTS",
        );
    }
    if (before.variantSchemaVersion !== 2)
      data.legacyVariantSnapshot = before.productVariants || [];
    data.productVariants = legacyProjection(input.variantOptions);
  }
  const merged = {
    ...before,
    ...data,
    prices: { ...before.prices, ...data.prices },
  };
  const publishing = merged.status === "published" && merged.isActive !== false;
  if (merged.variantSchemaVersion === 2) {
    validateVariants(
      merged.variantOptions || [],
      merged.variantsV2 || [],
      merged.gallery || [],
    );
    if (merged.variantsV2?.length) {
      data.commerce = commerceProjection(merged);
      data.commerce.published =
        publishing;
      data.commerce.revision = (before.commerce?.revision || 0) + 1;
      // Without an explicit channel (older clients), keep the previous
      // inference: clearing the flag on a former E-commerce product kept it
      // sellable as "both".
      data.salesMode =
        input.salesMode ||
        (merged.isEcommerce
          ? "ecommerce"
          : ["ecommerce", "both"].includes(before.salesMode)
            ? "both"
            : "catalog");
    } else if (merged.isEcommerce) {
      const id = `base-${merged.serialNumber || before.serialNumber}`;
      data.commerce = {
        ...before.commerce,
        published: publishing,
        revision: (before.commerce?.revision || 0) + 1,
        options: [],
        variants: [
          {
            id,
            sku: id.toUpperCase(),
            options: {},
            price: null,
            image: "",
            enabled: true,
            trackStock: false,
            quantity: 0,
          },
        ],
      };
      if (!structured && before.commerce?.variants?.length && !before.variantsV2?.length)
        data.commerce.variants = before.commerce.variants;
      data.salesMode = "ecommerce";
    } else if (before.commerce) {
      data.commerce = {
        ...before.commerce,
        ...(structured ? { options: [], variants: [] } : {}),
        published: publishing,
        revision: (before.commerce.revision || 0) + 1,
      };
    }
    // Only enforce readiness when publishing or changing a published product's essentials.
    if (
      publishing &&
      !readiness(merged).ready
    )
      throw new Exception(
        "Complete the required publication fields.",
        422,
        "PRODUCT_NOT_READY",
        readiness(merged).required,
      );
  }
  if (merged.variantSchemaVersion !== 2 && merged.isActive !== false &&
      (merged.status === "published" || merged.commerce?.published) && readiness(merged).required.price === false)
    throw new Exception("Price required for every enabled variant", 422, "PRODUCT_NOT_READY");
  return data;
}
async function update(serialNumber, input, previous) {
  const before = plain(previous);
  const { withAssignment } = require("../taxonomy.service");
  return withAssignment(input, (assignment, session) => {
    const fields = { ...input };
    delete fields.family;
    delete fields.subFamily;
    return persist(serialNumber, { ...fields, ...assignment }, before, session);
  }, before);
}
async function persist(serialNumber, input, before, session) {
  // Classification alone must never regenerate commerce, SKU or stock data.
  const data = Object.keys(input).every(key => ["catalogRevision", "family", "subFamily"].includes(key))
    ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== "catalogRevision"))
    : prepare(input, before);
  const requiresRevision =
    before.variantSchemaVersion === 2 || "variantsV2" in input || "catalogRevision" in input;
  if (
    requiresRevision &&
    input.catalogRevision !== (before.catalogRevision || 0)
  )
    conflict(
      "Product changed. Reload before saving; your edits have been kept.",
    );
  const criteria = { serialNumber, updatedAt: before.updatedAt };
  // Matches unversioned legacy records as revision zero.
  criteria.$or =
    (before.catalogRevision || 0) === 0
      ? [{ catalogRevision: 0 }, { catalogRevision: { $exists: false } }]
      : [{ catalogRevision: before.catalogRevision }];
  if (before.commerce)
    criteria["commerce.revision"] = before.commerce.revision || 0;
  const product = await Product.findOneAndUpdate(
    criteria,
    { $set: data, $inc: { catalogRevision: 1 } },
    { new: true, runValidators: true, session },
  )
    .populate("family", "name slug")
    .populate("subFamily", "name slug family");
  if (!product)
    conflict(
      "Product changed. Reload before saving; your edits have been kept.",
    );
  return product;
}
function serialize(doc) {
  const product = plain(doc);
  return product
    ? {
        ...product,
        catalogSummary: summary(product),
        metadata: require("./metadata")(product),
      }
    : product;
}
function publicProduct(doc) {
  const product = plain(doc);
  const fields = [
    "_id", "serialNumber", "slug", "name", "productId", "tags", "gallery",
    "shortDescription", "description", "material", "finishes", "dimensions",
    "installation", "applications", "specifications", "documents", "relatedProducts",
    "family", "subFamily", "productVariants", "variantOptions", "isActive",
  ];
  const result = Object.fromEntries(fields.filter(key => key in product).map(key => [key, product[key]]));
  if (result.family?.isActive === false) result.family = result.subFamily = null;
  if (result.subFamily?.isActive === false) result.subFamily = null;
  return { ...result, metadata: require("./metadata")(product) };
}
module.exports = { prepare, update, serialize, publicProduct };
