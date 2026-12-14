const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSnapshot, fetchSnapshot } = require('../src/services/noestSync.service');

const wilayas = [{ code: 16, nom: 'Alger', is_active: 1 }, { code: 50, nom: 'Inactive', is_active: 0 }];
const fees = { tarifs: { delivery: { 16: { wilaya_id: 16, tarif: '700', tarif_stopdesk: '450' } } } };
const communes = { 16: [
  { code_postal: '16021', wilaya_id: 16, nom: 'Bab Azzouar', is_active: 1 },
  { code_postal: '16030', wilaya_id: 16, nom: 'Bordj El Kiffan', is_active: 1 },
  { code_postal: '16099', wilaya_id: 16, nom: 'Inactive', is_active: 0 },
] };
const desks = { '16B': { code: '16B', name: 'Bab Ezzouar', commune: 'Bab Azzouar', address: 'Test address' },
  '16X': { code: '16X', name: 'Unknown', commune: 'Unknown' } };

test('carrier snapshot inherits rates, uses postal and station codes, and excludes inactive locations', () => {
  const { wilayas: result, warnings } = buildSnapshot(wilayas, fees, desks, communes);
  assert.equal(result.length, 1);
  const w = result[0];
  assert.equal(w.homePrice, 700);
  assert.equal(w.stopDeskPrice, 450);
  assert.equal(w.communes.length, 2);
  assert.equal(w.communes[0].code, '16021');
  assert.equal(w.communes[0].homePrice, null);
  assert.equal(w.communes[0].stopDeskEnabled, true);
  assert.equal(w.communes[0].offices[0].code, '16B');
  assert.equal(w.communes[1].stopDeskEnabled, false);
  assert.match(warnings[0], /16X/);
});
test('missing rates and malformed responses fail rather than overwrite settings', () => {
  assert.throws(() => buildSnapshot(wilayas, { tarifs: { delivery: [] } }, desks, communes), /no delivery tariffs/);
  assert.throws(() => buildSnapshot(wilayas, fees, desks, { 16: { success: false } }), /Invalid NOEST/);
});
test('legacy wilayas absent from snapshot are disabled', () => {
  const old = { code: '50', name: 'Old', homePrice: 100, stopDeskPrice: 100, homeEnabled: true, stopDeskEnabled: true,
    communes: [{ code: '50001', name: 'Old commune', homeEnabled: true, stopDeskEnabled: true, offices: [{ code: '50A', enabled: true }] }] };
  const result = buildSnapshot(wilayas, fees, desks, communes, [old]).wilayas[1];
  assert.equal(result.homeEnabled, false);
  assert.equal(result.communes[0].offices[0].enabled, false);
});
test('read-only sync authenticates and uses native NOEST endpoints', async () => {
  const responses = { '/get/wilayas': wilayas, '/fees': fees, '/desks': desks, '/get/communes/16': communes[16] };
  const calls = [];
  const result = await fetchSnapshot([], { token: 'test-token', fetcher: async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    const path = url.replace('https://app.noest-dz.com/api/public', '');
    calls.push(path);
    return { ok: true, json: async () => responses[path] };
  } });
  assert.equal(calls.length, 4);
  assert.equal(result.wilayas[0].communes[0].code, '16021');
  await assert.rejects(fetchSnapshot([], { token: '' }), /Configure NOEST_API_TOKEN/);
});
