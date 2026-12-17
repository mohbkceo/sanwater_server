const mongoose = require('mongoose');
const { ERRORS, SUCCESS } = require('../../config/messages');
const Family = require('../../models/family.model');
const SubFamily = require('../../models/subFamily.model');
const Product = require('../../models/product.model');
const CostumeException = require('../../utils/CostumeException');
const errorHandler = require('../../utils/error.middleware');
const { logActivity, logUpdateActivity } = require('../../utils/logger');
const { buildEntityDetails } = require('../../utils/audit');
const returnResponse = require('../../utils/responseHandler');
const {
  assignProductsToSubFamily,
  getFamilyTree, lockContainer,
  removeProductsFromSubFamily,
} = require('../../services/taxonomy.service');

function notFound(message) {
  return new CostumeException(ERRORS.NOT_FOUND.msg, ERRORS.NOT_FOUND.statusCode, ERRORS.NOT_FOUND.key, { message });
}

function actorFields(req, creating = false) {
  return creating
    ? { createdBy: req.user.uid, updatedBy: req.user.uid }
    : { updatedBy: req.user.uid };
}

async function getFamilies(req, res) {
  try {
    const families = await getFamilyTree({ admin: Boolean(req.catalogAdmin) });
    return returnResponse(res, SUCCESS.RESOURCES_FOUND, { families, ...(req.catalogAdmin ? { unassigned: await Product.countDocuments({ family: null }) } : {}) });
  } catch (error) { return errorHandler(res, error); }
}

async function getFamily(req, res) {
  try {
    const families = await getFamilyTree({ slug: req.params.slug });
    if (!families[0]) throw notFound('family_not_found');
    return returnResponse(res, SUCCESS.RESOURCES_FOUND, { family: families[0] });
  } catch (error) { return errorHandler(res, error); }
}

async function createFamily(req, res) {
  try {
    const family = await Family.create({ ...req.body, ...actorFields(req, true) });
    await logActivity(req, 'CREATE', 'Family', family._id, buildEntityDetails('Family', family, `Created family ${family.name}`));
    return returnResponse(res, SUCCESS.RESOURCES_CREATED, { family });
  } catch (error) { return errorHandler(res, error); }
}

async function updateFamily(req, res) {
  try {
    const before = await Family.findById(req.params.id).lean();
    if (!before) throw notFound('family_not_found');
    const family = await Family.findByIdAndUpdate(
      req.params.id,
      { ...req.body, ...actorFields(req) },
      { new: true, runValidators: true },
    );
    if (!family) throw notFound('family_not_found');
    await logUpdateActivity(req, 'UPDATE', 'Family', family._id, before, family, `Updated family ${family.name}`);
    return returnResponse(res, SUCCESS.RESOURCES_UPDATED, { family });
  } catch (error) { return errorHandler(res, error); }
}

async function deleteFamily(req, res) {
  try {
    const { family, affectedProductCount } = await mongoose.connection.transaction(async session => {
      const family = await Family.findByIdAndDelete(req.params.id, { session });
      if (!family) throw notFound('family_not_found');
      const children = await SubFamily.find({ family: family._id }).session(session).distinct('_id');
      await require('../../models/page_content.model').updateOne(
        { slug:'website', 'website.settings.featured':String(family._id) },
        { $unset:{'website.settings.featured':1}, $inc:{'website.revision':1} }, {session});
      const result = await Product.updateMany(
        { $or: [{ family: family._id }, { subFamily: { $in: children } }] },
        { $set: { family: null, subFamily: null }, $inc: { catalogRevision: 1 } }, { session });
      await SubFamily.deleteMany({ family: family._id }, { session });
      return { family, affectedProductCount: result.matchedCount };
    });
    await logActivity(req, 'DELETE', 'Family', family._id, buildEntityDetails('Family', family, `Deleted family ${family.name}`, { deleted: true, affectedProductCount }));
    return returnResponse(res, SUCCESS.RESOURCES_DELETED, { affectedProductCount });
  } catch (error) { return errorHandler(res, error); }
}

async function createSubFamily(req, res) {
  try {
    const { family, subFamily } = await mongoose.connection.transaction(async session => {
      const family = await lockContainer(Family, req.params.familyId, session);
      const subFamily = await new SubFamily({ ...req.body, family: family._id, ...actorFields(req, true) }).save({ session });
      return { family, subFamily };
    });
    await logActivity(req, 'CREATE', 'SubFamily', subFamily._id, buildEntityDetails('SubFamily', { ...subFamily.toObject(), family: { _id: family._id, name: family.name } }, `Created sub family ${subFamily.name}`));
    return returnResponse(res, SUCCESS.RESOURCES_CREATED, { subFamily });
  } catch (error) { return errorHandler(res, error); }
}

async function updateSubFamily(req, res) {
  try {
    const { before, subFamily } = await mongoose.connection.transaction(async session => {
      const before = await SubFamily.findById(req.params.id).session(session).lean();
      if (!before) throw notFound('sub_family_not_found');
      if (req.body.family && String(before.family) !== req.body.family) {
        await lockContainer(Family, req.body.family, session);
        await Product.updateMany({ subFamily: before._id }, {
          $set: { family: req.body.family }, $inc: { catalogRevision: 1 },
        }, { session });
      }
      const subFamily = await SubFamily.findByIdAndUpdate(before._id,
        { ...req.body, ...actorFields(req) }, { session, new: true, runValidators: true });
      return { before, subFamily };
    });
    await logUpdateActivity(req, 'UPDATE', 'SubFamily', subFamily._id, before, subFamily, `Updated sub family ${subFamily.name}`);
    return returnResponse(res, SUCCESS.RESOURCES_UPDATED, { subFamily });
  } catch (error) { return errorHandler(res, error); }
}

async function assignProducts(req, res) {
  try {
    const result = await assignProductsToSubFamily(req.params.id, req.body.productIds);
    await logActivity(req, 'MOVE', 'SubFamily', result.subFamily._id, {
      summary: `Assigned ${result.assignedCount} product${result.assignedCount === 1 ? '' : 's'} to ${result.subFamily.name}`,
      entity: { id: result.subFamily._id, name: result.subFamily.name },
      changedFields: ['products.subFamily'],
      changes: [{ field: 'products.subFamily', label: 'Sub Family', before: 'Previous assignment', after: result.subFamily.name }],
      affectedProductCount: result.assignedCount,
    });
    return returnResponse(res, SUCCESS.RESOURCES_UPDATED, {
      assignedCount: result.assignedCount,
      matchedCount: result.matchedCount,
    });
  } catch (error) { return errorHandler(res, error); }
}

async function removeProducts(req, res) {
  try {
    const result = await removeProductsFromSubFamily(req.params.id, req.body.productIds);
    await logActivity(req, 'MOVE', 'SubFamily', result.subFamily._id, {
      summary: `Removed ${result.removedCount} product${result.removedCount === 1 ? '' : 's'} from ${result.subFamily.name}`,
      entity: { id: result.subFamily._id, name: result.subFamily.name },
      changedFields: ['products.subFamily'],
      changes: [{ field: 'products.subFamily', label: 'Sub Family', before: result.subFamily.name, after: 'Parent family' }],
      affectedProductCount: result.removedCount,
    });
    return returnResponse(res, SUCCESS.RESOURCES_UPDATED, { removedCount: result.removedCount });
  } catch (error) { return errorHandler(res, error); }
}

async function deleteSubFamily(req, res) {
  try {
    const { source, affectedProductCount } = await mongoose.connection.transaction(async session => {
      const source = await SubFamily.findByIdAndDelete(req.params.id, { session });
      if (!source) throw notFound('sub_family_not_found');
      const result = await Product.updateMany({ subFamily: source._id },
        { $set: { subFamily: null }, $inc: { catalogRevision: 1 } }, { session });
      return { source, affectedProductCount: result.matchedCount };
    });
    await logActivity(req, 'DELETE', 'SubFamily', source._id, buildEntityDetails('SubFamily', source, `Deleted sub family ${source.name}`, { deleted: true, affectedProductCount }));
    return returnResponse(res, SUCCESS.RESOURCES_DELETED, { affectedProductCount });
  } catch (error) { return errorHandler(res, error); }
}

module.exports = {
  assignProducts, removeProducts,
  createFamily, createSubFamily, deleteFamily, deleteSubFamily,
  getFamilies, getFamily, updateFamily, updateSubFamily,
};
