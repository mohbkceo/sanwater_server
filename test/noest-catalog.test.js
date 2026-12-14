const test = require('node:test');
const assert = require('node:assert/strict');
const catalog = require('../src/data/noest-shipping-catalog.json');
const { bulk } = require('../src/middlewares/validators/schemas/shippingValidator');
const { calculateShipping, validateWilayas } = require('../src/services/shipping.service');
test('bundled catalog is valid, complete and has no unknown rates', () => {
  assert.equal(catalog.length, 58);
  assert.equal(catalog.flatMap(w => w.communes).length, 1541);
  assert.equal(catalog.filter(w => w.homeEnabled).length, 56);
  assert.equal(catalog.flatMap(w => w.communes.flatMap(c => c.offices)).length, 113);
  assert.equal(bulk.validate({ revision: 0, wilayas: catalog }).error, undefined);
  validateWilayas(catalog);
  // 2019 division: El Borma stayed in Ouargla, Tabelbala moved to Béni Abbès.
  assert.deepEqual(catalog.filter(w => ['30', '55'].includes(w.code)).map(w => w.communes.length), [8, 13]);
  assert.ok(catalog.find(w => w.code === '30').communes.some(c => c.code === '3021'));
  assert.ok(catalog.find(w => w.code === '52').communes.some(c => c.code === '0812'));
  for (const w of catalog) for (const c of w.communes) {
    assert.equal(c.homePrice, null);
    assert.equal(c.stopDeskPrice, null);
    assert.equal(c.stopDeskEnabled, w.stopDeskEnabled && c.offices.length > 0);
  }
});
test('Algiers home and listed pickup office inherit the published tariff', () => {
  const w = catalog.find(w => w.code === '16');
  const c = w.communes.find(c => c.offices.some(o => o.code === '16B'));
  assert.ok(c);
  const destination = { wilayaCode: w.code, communeCode: c.code };
  assert.equal(calculateShipping({ wilayas: catalog }, { ...destination, deliveryType: 'home' }).shippingFee, 450);
  assert.equal(calculateShipping({ wilayas: catalog }, { ...destination, deliveryType: 'stopDesk', officeCode: '16B' }).shippingFee, 300);
});
