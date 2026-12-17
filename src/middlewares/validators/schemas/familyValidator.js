const Joi = require('joi');
const common = {
  name: Joi.string().trim().min(1).max(120).pattern(/^[^<>]+$/),
  image: Joi.string().uri({ scheme: ['https', 'http'] }).allow('', null).trim(),
  isActive: Joi.boolean(),
};
const createFamilySchema = Joi.object({ ...common, name: common.name.required() }).required();
const updateFamilySchema = Joi.object(common).min(1).required();
const createSubFamilySchema = createFamilySchema;
const updateSubFamilySchema = Joi.object({ ...common, family: Joi.string().hex().length(24) }).min(1).required();
const deleteFamilySchema = Joi.object({});
const deleteSubFamilySchema = deleteFamilySchema;
const productIdsSchema = Joi.object({
  productIds: Joi.array().items(Joi.string().hex().length(24)).min(1).max(200).unique().required(),
});

module.exports = {
  createFamilySchema, updateFamilySchema, createSubFamilySchema,
  updateSubFamilySchema, deleteFamilySchema, deleteSubFamilySchema,
  productIdsSchema,
};
