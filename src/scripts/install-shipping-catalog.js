const ShippingConfig = require('../models/shippingConfig.model');
const { bulk } = require('../middlewares/validators/schemas/shippingValidator');
const { validateWilayas } = require('../services/shipping.service');
const wilayas = require('../data/noest-shipping-catalog.json');
const VERSION = 'static-noest-2026-12-14-v2';

// Replace the previous tariff catalog once. Future restarts preserve admin edits.
async function installShippingCatalog() {
  if (await ShippingConfig.exists({ _id: 'noest', catalogVersion: VERSION })) return;
  const { error, value } = bulk.validate({ revision: 0, wilayas }, { abortEarly: false });
  if (error) throw error;
  validateWilayas(value.wilayas);
  try {
    await ShippingConfig.updateOne({ _id: 'noest', catalogVersion: { $ne: VERSION } },
      { $set: { wilayas: value.wilayas, catalogVersion: VERSION }, $inc: { revision: 1 } },
      { upsert: true, runValidators: true, setDefaultsOnInsert: false });
  } catch (err) {
    // A concurrent startup or an already-installed catalog can cause duplicate _id on upsert.
    if (err.code !== 11000 || !await ShippingConfig.exists({ _id: 'noest', catalogVersion: VERSION })) throw err;
  }
}
module.exports = { installShippingCatalog, VERSION };
