const { test } = require('node:test');
const assert = require('node:assert/strict');
const metadata = require('../src/services/products/metadata');
test('landing metadata and initial HTML are product-specific while catalog metadata is branded', () => {
  const product = { name: 'Fixture <water>', productId: 'QA', isActive: true, commerce: { published: true }, gallery: ['https://example.test/product.webp'] };
  const standalone = metadata(product, { path: '/products/landing_product/QA' });
  assert.equal(standalone.title, 'Fixture');
  assert.notEqual(metadata(product).title, standalone.title);
  const shell = '<html><head><link rel="icon" href="/logo-white.svg"><title>San Water</title><meta property="og:title" content="San Water"></head><body><div id="root"></div></body></html>';
  const html = metadata.renderLandingHTML(shell, standalone);
  assert.doesNotMatch(html, /San Water|logo-white/);
  assert.match(html, /product-icon.svg/);
  assert.match(html, /og:title[^>]*Fixture/);
  assert.match(html, /twitter:title[^>]*Fixture/);
  assert.match(html, /id="root"/);
});
