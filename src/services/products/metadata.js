const { plainText, publicOrigin, metadataTags } = require("../newsMetadata");
// `path` selects the generated canonical page. E-commerce products are not in
// the public catalog, so their public serializers pass the landing page path.
function productMetadata(product, { path } = {}) {
  const site = process.env.PUBLIC_SITE_NAME || "San Water";
  const origin = publicOrigin();
  let canonicalUrl = null;
  // Existing canonical URLs are immutable during ordinary catalog editing.
  try {
    const url = new URL(product.seo?.canonicalUrl);
    if (
      ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password
    )
      canonicalUrl = url.href;
  } catch {
    /* Generate only when an origin is configured. */
  }
  if (!canonicalUrl && origin && (product.slug || product.serialNumber))
    canonicalUrl = `${origin}${path || `/products/view/${encodeURIComponent(product.slug || product.serialNumber)}`}`;
  const standalone = path?.startsWith("/products/landing_product/");
  const title = standalone ? plainText(product.name || product.productId) : `${plainText(product.name || product.productId)} | ${site}`;
  const data = {
    title,
    description: plainText(
      product.shortDescription || product.description || "",
    ).slice(0, 160),
    canonicalUrl,
    image: product.gallery?.[0] || null,
    robots:
      product.isActive &&
      product.status !== "archived" &&
      (!product.commerce || product.commerce.published)
        ? "index,follow"
        : "noindex,nofollow",
  };
  if (standalone) {
    if (data.image) {
      try {
        const imageUrl = new URL(data.image, origin || undefined);
        data.image = ["https:", "http:"].includes(imageUrl.protocol) ? imageUrl.href : null;
      } catch { data.image = null; }
    }
    data.openGraph = { title, description: data.description, image: data.image, url: canonicalUrl, type: 'website' };
    data.twitter = { card: data.image ? 'summary_large_image' : 'summary', title, description: data.description, image: data.image };
  }
  return data;
}
function renderLandingHTML(template, data) {
  return template.replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, '')
    .replace(/<meta\b(?=[^>]*(?:name|property)=["'](?:description|robots|og:[^"']+|twitter:[^"']+)["'])[^>]*>/gi, '')
    .replace(/<link\b(?=[^>]*rel=["'](?:canonical|icon)["'])[^>]*>/gi, '')
    .replace('</head>', `<link rel="icon" type="image/svg+xml" href="/product-icon.svg">${metadataTags(data)}</head>`);
}
module.exports = productMetadata;
module.exports.renderLandingHTML = renderLandingHTML;
