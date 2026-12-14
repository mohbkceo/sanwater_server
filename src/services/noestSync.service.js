const CostumeException = require('../utils/CostumeException');
const BASE = 'https://app.noest-dz.com/api/public';
const fail = message => new CostumeException(message, 502, 'NOEST_SYNC_FAILED');
const list = (value, label) => {
  if (!value || typeof value !== 'object' || value.success === false) throw fail('Invalid NOEST ' + label + ' response');
  const rows = Object.values(value);
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw fail('Invalid NOEST ' + label + ' records');
  return rows;
};
const active = row => row.is_active == null || Number(row.is_active) === 1;
const nameKey = value => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const codeOf = value => {
  const s = String(value ?? '').trim();
  return /^\d{1,2}$/.test(s) && Number(s) > 0 ? String(Number(s)).padStart(2, '0') : null;
};
const rate = value => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
};

function buildSnapshot(wilayaBody, feeBody, deskBody, communeBodies, previous = []) {
  const feeRows = list(feeBody?.tarifs?.delivery, 'tariffs');
  if (!feeRows.length) throw fail('NOEST returned no delivery tariffs; existing settings were not changed');
  const fees = new Map();
  for (const row of feeRows) {
    const code = codeOf(row.wilaya_id);
    if (!code || fees.has(code)) throw fail('Invalid or duplicate NOEST tariff code');
    fees.set(code, row);
  }
  const desks = list(deskBody, 'offices').filter(active);
  const warnings = [];
  const wilayas = list(wilayaBody, 'wilayas').filter(active).map(row => {
    const code = codeOf(row.code), name = String(row.nom ?? '').trim();
    if (!code || !name) throw fail('NOEST wilaya missing code or name');
    const fee = fees.get(code);
    const homePrice = rate(fee?.tarif), stopDeskPrice = rate(fee?.tarif_stopdesk);
    const communes = list(communeBodies[code], 'communes ' + code).filter(active).map(c => {
      if (c.wilaya_id != null && codeOf(c.wilaya_id) !== code) throw fail('NOEST commune has incorrect parent wilaya');
      const communeCode = String(c.code_postal ?? '').trim(), communeName = String(c.nom ?? '').trim();
      if (!/^\d+$/.test(communeCode) || !communeName) throw fail('NOEST commune missing postal code or name in wilaya ' + code);
      return { code: communeCode, name: communeName, homePrice: null, stopDeskPrice: null,
        homeEnabled: homePrice !== null, stopDeskEnabled: false, offices: [] };
    });
    if (new Set(communes.map(c => c.code)).size !== communes.length) throw fail('Duplicate NOEST commune code in wilaya ' + code);
    for (const desk of desks) {
      const stationCode = String(desk.code ?? '').trim();
      const prefix = /^(\d{1,2})[A-Za-z]/.exec(stationCode);
      if (!prefix || codeOf(prefix[1]) !== code) continue;
      const key = nameKey(desk.commune);
      const matches = key ? communes.filter(c => nameKey(c.name) === key) : [];
      if (matches.length !== 1) { warnings.push('Unmatched office ' + stationCode + ' (' + String(desk.commune ?? '') + ')'); continue; }
      const commune = matches[0];
      if (commune.offices.some(o => o.code === stationCode)) throw fail('Duplicate NOEST office ' + stationCode);
      commune.offices.push({ code: stationCode, name: String(desk.name || stationCode).trim(),
        address: String(desk.address ?? '').trim(), enabled: true });
      commune.stopDeskEnabled = stopDeskPrice !== null;
    }
    return { code, name, homePrice, stopDeskPrice, homeEnabled: homePrice !== null,
      stopDeskEnabled: stopDeskPrice !== null, communes };
  });
  if (new Set(wilayas.map(w => w.code)).size !== wilayas.length) throw fail('Duplicate NOEST wilaya code');
  if (!wilayas.some(w => w.communes.some(c => c.homeEnabled || c.stopDeskEnabled))) throw fail('NOEST returned no usable destinations; existing settings were not changed');
  // Bulk saves merge by wilaya code. Explicitly disable legacy codes absent from the carrier snapshot.
  const importedCodes = new Set(wilayas.map(w => w.code));
  for (const old of previous) {
    if (!importedCodes.has(old.code)) wilayas.push({ ...old, homeEnabled: false, stopDeskEnabled: false,
      communes: old.communes.map(c => ({ ...c, homeEnabled: false, stopDeskEnabled: false,
        offices: c.offices.map(o => ({ ...o, enabled: false })) })) });
  }
  return { wilayas: wilayas.sort((a, b) => a.code.localeCompare(b.code, 'en', { numeric: true })), warnings };
}

async function fetchSnapshot(previous, { token = process.env.NOEST_API_TOKEN, fetcher = globalThis.fetch } = {}) {
  token = String(token ?? '').trim().replace(/^Bearer\s+/i, '');
  if (!token) throw new CostumeException('Configure NOEST_API_TOKEN on the server before synchronizing.', 503, 'NOEST_NOT_CONFIGURED');
  const request = async path => {
    try {
      const response = await fetcher(BASE + path, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
        signal: AbortSignal.timeout(12000), redirect: 'error' });
      if (!response.ok) throw fail('NOEST request failed (HTTP ' + response.status + ')');
      return await response.json();
    } catch (error) {
      if (error instanceof CostumeException) throw error;
      throw fail('NOEST request failed or timed out; existing settings were not changed');
    }
  };
  const [wilayas, fees, desks] = await Promise.all([request('/get/wilayas'), request('/fees'), request('/desks')]);
  const codes = list(wilayas, 'wilayas').filter(active).map(w => codeOf(w.code));
  if (!codes.length || codes.some(c => !c) || new Set(codes).size !== codes.length) throw fail('Invalid NOEST wilaya list');
  const communes = {};
  // Bound parallel requests instead of flooding the carrier.
  for (let i = 0; i < codes.length; i += 8) {
    await Promise.all(codes.slice(i, i + 8).map(async code => {
      communes[code] = await request('/get/communes/' + Number(code));
    }));
  }
  return buildSnapshot(wilayas, fees, desks, communes, previous);
}
module.exports = { buildSnapshot, fetchSnapshot };
