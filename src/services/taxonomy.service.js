const mongoose = require('mongoose');
const Family = require('../models/family.model');
const SubFamily = require('../models/subFamily.model');
const Product = require('../models/product.model');
const CostumeException = require('../utils/CostumeException');
const { ERRORS } = require('../config/messages');
const { publicCatalogFilter } = require('./products/visibility');

function invalidTaxonomy(message) {
  return new CostumeException(ERRORS.INVALID.msg, ERRORS.INVALID.statusCode, ERRORS.INVALID.key, { message });
}

async function resolveSubFamilyAssignment(subFamilyId, { activeOnly = false, session } = {}) {
  if (!mongoose.isValidObjectId(subFamilyId)) throw invalidTaxonomy('invalid_sub_family');

  if (session) {
    const child = await lockContainer(SubFamily, subFamilyId, session);
    const parent = await lockContainer(Family, child.family, session);
    if (activeOnly && (!child.isActive || !parent.isActive)) throw invalidTaxonomy('inactive_taxonomy');
    return { family: parent._id, subFamily: child._id };
  }
  const query = SubFamily.findById(subFamilyId).populate('family');

  const subFamily = await query;
  if (!subFamily || !subFamily.family) throw invalidTaxonomy('sub_family_not_found');
  if (activeOnly && (!subFamily.isActive || !subFamily.family.isActive)) {
    throw invalidTaxonomy('inactive_taxonomy');
  }

  return { subFamily: subFamily._id, family: subFamily.family._id };
}

// Updating the destination inside the same transaction makes concurrent
// moves/deletes conflict even when they did not see the incoming product.
async function lockContainer(Model, id, session) {
  if (!mongoose.isValidObjectId(id)) throw invalidTaxonomy('invalid_container');
  const doc = await Model.findByIdAndUpdate(id, { $inc: { __v: 1 } }, { session, timestamps: false });
  if (!doc) throw invalidTaxonomy('container_not_found');
  return doc;
}

async function withAssignment(input, write, previous = {}) {
  if (input.subFamily === undefined && input.family === undefined) return write({});
  if (!input.subFamily && !input.family) {
    return write(input.family === undefined ? { subFamily: null } : { family: null, subFamily: null });
  }
  return mongoose.connection.transaction(async session => {
    const previousSub = previous.subFamily?._id || previous.subFamily;
    if (input.subFamily) {
      const assignment = await resolveSubFamilyAssignment(input.subFamily, { session });
      if (String(previousSub) !== String(input.subFamily) || input.family === undefined ||
          String(input.family) === String(assignment.family)) return write(assignment, session);
    }
    if (input.family) await lockContainer(Family, input.family, session);
    return write({ family: input.family || null, subFamily: null }, session);
  });
}

function changeMembership(subFamilyId, ids, remove) {
  const productIds = [...new Set(ids.map(String))];
  if (!productIds.length || productIds.some(id => !mongoose.isValidObjectId(id))) throw invalidTaxonomy('invalid_product_ids');
  return mongoose.connection.transaction(async session => {
    const subFamily = await lockContainer(SubFamily, subFamilyId, session);
    await lockContainer(Family, subFamily.family, session);
    const query = { _id: { $in: productIds } };
    if (await Product.countDocuments(query, { session }) !== productIds.length) throw invalidTaxonomy('one_or_more_products_not_found');
    if (remove) query.subFamily = subFamily._id;
    const result = await Product.updateMany(query, {
      $set: { subFamily: remove ? null : subFamily._id, family: subFamily.family },
      $inc: { catalogRevision: 1 },
    }, { session });
    return { subFamily, matchedCount: result.matchedCount, [remove ? 'removedCount' : 'assignedCount']: result.modifiedCount };
  });
}
const assignProductsToSubFamily = (id, ids) => changeMembership(id, ids, false);
const removeProductsFromSubFamily = (id, ids) => changeMembership(id, ids, true);

async function resolveCatalogFilter({ family, subFamily, publicOnly = false } = {}) {
  const filter = {};
  let familyDoc = null;
  let subFamilyDoc = null;

  if (family) {
    const criteria = mongoose.isValidObjectId(family) ? { _id: family } : { slug: String(family).toLowerCase() };
    familyDoc = await Family.findOne({ ...criteria, ...(publicOnly ? { isActive: true } : {}) }).lean();
    if (!familyDoc) return { _id: null };
    filter.family = familyDoc._id;
  }

  if (subFamily) {
    const criteria = mongoose.isValidObjectId(subFamily) ? { _id: subFamily } : { slug: String(subFamily).toLowerCase() };
    subFamilyDoc = await SubFamily.findOne({
      ...criteria,
      ...(familyDoc ? { family: familyDoc._id } : {}),
      ...(publicOnly ? { isActive: true } : {}),
    }).lean();
    if (!subFamilyDoc) return { _id: null };
    if (familyDoc && String(subFamilyDoc.family) !== String(familyDoc._id)) return { _id: null };
    filter.subFamily = subFamilyDoc._id;
    filter.family = subFamilyDoc.family;
  }

  if (publicOnly) {
    if (subFamilyDoc && !familyDoc) {
      const parent = await Family.findOne({ _id: subFamilyDoc.family, isActive: true }).lean();
      if (!parent) return { _id: null };
    }
  }

  return filter;
}

async function getFamilyTree({ admin = false, slug } = {}) {
  const familyQuery = { ...(admin ? {} : { isActive: true }), ...(slug ? { slug: String(slug).toLowerCase() } : {}) };
  const families = await Family.find(familyQuery).sort({ name: 1 }).lean();
  if (!families.length) return [];

  const familyIds = families.map((family) => family._id);
  const subFamilies = await SubFamily.find({
    family: { $in: familyIds },
    ...(admin ? {} : { isActive: true }),
  }).sort({ name: 1 }).lean();

  // Public counts follow the public catalog policy, so E-commerce products
  // (landing-page only) are never counted in family navigation.
  const publicMatch = admin ? {} : publicCatalogFilter();
  const [familyCounts, subFamilyCounts] = await Promise.all([
    Product.aggregate([
      { $match: { family: { $in: familyIds }, ...publicMatch } },
      { $group: { _id: '$family', count: { $sum: 1 } } },
    ]),
    Product.aggregate([
      { $match: { subFamily: { $in: subFamilies.map((entry) => entry._id) }, ...publicMatch } },
      { $group: { _id: '$subFamily', count: { $sum: 1 } } },
    ]),
  ]);

  const familyCountMap = new Map(familyCounts.map((entry) => [String(entry._id), entry.count]));
  const subFamilyCountMap = new Map(subFamilyCounts.map((entry) => [String(entry._id), entry.count]));
  const grouped = new Map();
  subFamilies.forEach((entry) => {
    const key = String(entry.family);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push({
      _id: entry._id,
      name: entry.name,
      slug: entry.slug,
      image: entry.image,
      isActive: entry.isActive,
      productCount: subFamilyCountMap.get(String(entry._id)) || 0,
    });
  });

  const byName = (a,b) => a.name.localeCompare(b.name, 'fr', {sensitivity:'base', numeric:true});
  for (const children of grouped.values()) children.sort(byName);
  return families.sort(byName).map((family) => ({
    _id: family._id,
    name: family.name,
    slug: family.slug,
    image: family.image,
    isActive: family.isActive,
    seo: family.seo || {},
    productCount: familyCountMap.get(String(family._id)) || 0,
    subFamilyCount: (grouped.get(String(family._id)) || []).length,
    subFamilies: grouped.get(String(family._id)) || [],
  }));
}

module.exports = {
  lockContainer, withAssignment,
  assignProductsToSubFamily,
  getFamilyTree,
  removeProductsFromSubFamily,
  resolveCatalogFilter,
  resolveSubFamilyAssignment,
};
