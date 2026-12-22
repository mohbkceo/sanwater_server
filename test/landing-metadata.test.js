const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const Product = require('../src/models/product.model');
const metadata = require('../src/services/products/metadata');
const errorHandler = require('../src/utils/error.middleware');
const sift = require(require.resolve('sift', { paths: [path.dirname(require.resolve('mongoose'))] })).default;

const app = express();
app.use('/ecommerce', require('../src/routes/ecommerce.routes'));
app.use(require('../src/middlewares/notFound'));
app.use((err, req, res, _next) => errorHandler(res, err));

const base = {
  isActive: true, salesMode: 'ecommerce', gallery: ['https://example.test/product.webp'],
  prices: { productPrice: 10 }, commerce: { published: true, variants: [{ enabled: true, price: 10 }] },
};
const products = [
  { ...base, serialNumber: 'live', name: 'Fixture <water>' },
  { ...base, serialNumber: 'both', name: 'Both', salesMode: 'both' },
  { ...base, serialNumber: 'inactive', name: 'Inactive', isActive: false },
  { ...base, serialNumber: 'unpublished', name: 'Unpublished', commerce: { ...base.commerce, published: false } },
  { ...base, serialNumber: 'catalog', name: 'Catalog', salesMode: 'catalog' },
  { ...base, serialNumber: 'no-variant', name: 'No variant', commerce: { published: true, variants: [] } },
];
const origins = ['PUBLIC_SITE_ORIGIN', 'FRONTEND_URL'].map(key => [key, process.env[key]]);
afterEach(() => {
  mock.restoreAll();
  for (const [key, value] of origins) if (value === undefined) delete process.env[key]; else process.env[key] = value;
});

test('landing metadata is product-specific while catalog metadata is branded', () => {
  const standalone = metadata(products[0], { path: '/products/landing_product/live' });
  assert.equal(standalone.title, 'Fixture');
  assert.equal(standalone.openGraph.title, 'Fixture');
  assert.equal(standalone.twitter.title, 'Fixture');
  assert.notEqual(metadata(products[0]).title, standalone.title);
});

test('public metadata needs neither authentication, a site origin nor a request to the frontend', async () => {
  delete process.env.PUBLIC_SITE_ORIGIN;
  delete process.env.FRONTEND_URL;
  mock.method(Product, 'findOne', filter => ({ lean: async () => products.find(sift(filter)) || null }));
  const outbound = mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected request'); });
  mock.method(console, 'error', () => {});
  for (const serial of ['live', 'both']) {
    const { body } = await request(app).get(`/ecommerce/products/${serial}/metadata`).expect(200);
    assert.equal(body.data.robots, 'index,follow');
    assert.equal(body.data.canonicalUrl, null);
    assert.equal(body.data.openGraph.image, 'https://example.test/product.webp');
  }
  for (const serial of ['inactive', 'unpublished', 'catalog', 'no-variant', 'missing']) {
    const { body } = await request(app).get(`/ecommerce/products/${serial}/metadata`).expect(404);
    assert.equal(body.code, 'PRODUCT_UNAVAILABLE');
  }
  assert.equal(outbound.mock.callCount(), 0);

  process.env.PUBLIC_SITE_ORIGIN = 'https://www.example.test';
  const { body } = await request(app).get('/ecommerce/products/live/metadata').expect(200);
  assert.equal(body.data.openGraph.url, 'https://www.example.test/products/landing_product/live');
});
