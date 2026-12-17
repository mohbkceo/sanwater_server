const { test, before, after, mock } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const request = require("supertest");
const { randomUUID } = require("node:crypto");
const Product = require("../src/models/product.model");
const Family = require("../src/models/family.model");
const SubFamily = require("../src/models/subFamily.model");
const User = require("../src/models/user.model");
const TokenServices = require("../src/services/tokenServices");
const {
  generateCombinations,
  convertLegacy,
} = require("../src/services/products/variants");
const { migrateVariants } = require("../src/services/products/migrateVariants");
const inventory = require("../src/services/ecommerce/inventory.service");
let repl, app, admin, viewer, family, subFamily;
const img = "https://res.cloudinary.com/test/image/upload/product.png";
const options = [
  {
    id: "color",
    name: "Color",
    type: "color",
    values: [
      { id: "black", label: "Black", swatchHex: "#202020" },
      { id: "white", label: "White", swatchHex: "#FFFFFF" },
    ],
  },
];
function payload() {
  return {
    name: "Test mixer",
    productId: `M-${randomUUID().slice(0, 8)}`,
    family: String(family._id),
    subFamily: String(subFamily._id),
    gallery: [img],
    prices: { productPrice: 100 },
    status: "draft",
    isActive: false,
    isEcommerce: true,
    variantSchemaVersion: 2,
    variantOptions: structuredClone(options),
    variantsV2: generateCombinations(options).variants,
  };
}
const as = (method, url, user = admin) =>
  request(app)
    [method](url)
    .set("Cookie", `access_token=${user._id}; csrf_token=catalog-test`)
    .set("X-CSRF-Token", "catalog-test");
async function create(changes = {}) {
  return (
    await as("post", "/products")
      .send({ ...payload(), ...changes })
      .expect(201)
  ).body.data;
}
before(
  async () => {
    process.env.NODE_ENV = "production";
    process.env.PUBLIC_KEY = "test";
    repl = await MongoMemoryReplSet.create({
      replSet: { count: 1 },
      binary: { version: "7.0.14" },
    });
    await mongoose.connect(repl.getUri());
    await Promise.all(
      [Product, Family, SubFamily, User].map((model) => model.init()),
    );
    admin = await User.create({
      fullName: "Catalog Admin",
      email: "catalog-admin@example.test",
      password: "test",
      role: "super_admin",
    });
    viewer = await User.create({
      fullName: "Catalog Viewer",
      email: "catalog-viewer@example.test",
      password: "test",
      role: "admin",
      permissions: ["products.view"],
    });
    family = await Family.create({ name: "Mixers" });
    subFamily = await SubFamily.create({ name: "Basin", family: family._id });
    mock.method(TokenServices.prototype, "verify", async function () {
      return { uid: this.token, role: "admin", type: "access" };
    });
    app = require("../src/app");
  },
  { timeout: 180000 },
);
after(async () => {
  mock.restoreAll();
  await mongoose.disconnect();
  await repl?.stop();
});
test("create persists V2 and deterministic public compatibility without changing serial URLs", async () => {
  const rows = generateCombinations(options).variants;
  Object.assign(rows[1], { priceOverride: 0, imageUrl: img, trackInventory: true, stockQuantity: 2 });
  const product = await create({
    status: "published", isActive: true, variantsV2: rows,
    shortDescription: "Mitigeur mural", specifications: [{ label: "Hauteur", value: "20 cm" }],
  });
  assert.equal(product.variantsV2.length, 2);
  assert.equal(product.commerce.variants.length, 2);
  assert.equal(product.productVariants[0].variantType, "Color");
  assert.equal(product.commerce.variants[0].price, null);
  // E-commerce products are not part of the public catalog; their only
  // public page is the landing page. Admin access is unchanged.
  await request(app).get(`/products/${product.serialNumber}`).expect(404);
  await request(app).get(`/products/${product.slug}`).expect(404);
  await as("get", `/products/admin/${product.serialNumber}`).expect(200);
  await request(app).get(`/ecommerce/products/${product.slug}`).expect(200);
  const url = `/ecommerce/products/${product.serialNumber}?by=serial`;
  const detail = (await request(app).get(url).expect(200)).body.data;
  assert.deepEqual(detail.variantOptions, options);
  assert.equal(detail.shortDescription, "Mitigeur mural");
  assert.equal(detail.specifications[0].value, "20 cm");
  assert.equal(detail.subFamily.name, subFamily.name);
  assert.deepEqual(detail.variants.map(v => v.id), rows.map(v => v.id));
  assert.equal(detail.variants[0].available, true);
  assert.equal(detail.variants[0].maxQuantity, 1000);
  assert.deepEqual(detail.variants[1].options, { Color: "White" });
  assert.equal(detail.variants[1].price, 0);
  assert.equal(detail.variants[1].image, img);
  assert.equal(detail.variants[1].maxQuantity, 2);
  await request(app).get(`/ecommerce/products/${product.slug}?by=serial`).expect(404);
  await Product.updateOne({ _id: product._id }, { $set: { "commerce.variants.1.quantity": 0 } });
  const changed = (await request(app).get(url).expect(200)).body.data;
  assert.equal(changed.variants[1].available, false);
  assert.equal(changed.variants[1].maxQuantity, 0);
  await Product.updateOne({ _id: product._id }, { $set: { "commerce.published": false } });
  await request(app).get(url).expect(404);
});
test("rename retains identity, zero overrides, stock and images and leaves canonical metadata stable", async () => {
  const product = await create();
  const nextOptions = structuredClone(product.variantOptions);
  nextOptions[0].name = "Colour";
  nextOptions[0].values[0].label = "Noir";
  nextOptions[0].values.reverse();
  const rows = product.variantsV2.map((row) => ({
    ...row,
    priceOverride: 0,
    stockQuantity: 7,
    trackInventory: true,
    imageUrl: img,
  }));
  const response = await as("put", `/products/${product.serialNumber}`)
    .send({
      catalogRevision: product.catalogRevision,
      variantSchemaVersion: 2,
      variantOptions: nextOptions,
      variantsV2: rows,
    })
    .expect(200);
  assert.equal(response.body.data.variantsV2[0].id, product.variantsV2[0].id);
  assert.equal(response.body.data.commerce.variants[0].options.Colour, "Noir");
  assert.equal(response.body.data.slug, product.slug);
  assert.equal(response.body.data.commerce.variants[0].price, 0);
  assert.equal(response.body.data.commerce.variants[0].quantity, 7);
  const legacySave = await as("put", `/products/${product.serialNumber}`)
    .send({ productVariants: [] })
    .expect(409);
  assert.equal(legacySave.body.code, "VARIANTS_V2_REQUIRED");
});
test("disabled checkout fails closed and still applies the public submission limit", async (t) => {
  const previous = process.env.ECOMMERCE_CHECKOUT_ENABLED;
  process.env.ECOMMERCE_CHECKOUT_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.ECOMMERCE_CHECKOUT_ENABLED;
    else process.env.ECOMMERCE_CHECKOUT_ENABLED = previous;
  });
  const Order = require("../src/models/ecommerceOrder.model");
  const beforeCount = await Order.countDocuments();
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await request(app).post("/ecommerce/checkout").send({}).expect(503);
    assert.equal(response.body.code, "CHECKOUT_DISABLED");
  }
  await request(app).post("/ecommerce/checkout").send({}).expect(429);
  assert.equal(await Order.countDocuments(), beforeCount);
});
test("concurrent conflicting saves yield one success and one conflict", async () => {
  const product = await create();
  const responses = await Promise.all(
    ["One", "Two"].map((name) =>
      as("put", `/products/${product.serialNumber}`).send({
        name,
        catalogRevision: product.catalogRevision,
      }),
    ),
  );
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
});
test("invalid stock, cents, option references and unowned images are rejected on the server", async () => {
  for (const change of [
    (row) => {
      row.stockQuantity = -1;
    },
    (row) => {
      row.priceOverride = 0.001;
    },
    (row) => {
      row.selections[0].valueId = "orphan";
    },
    (row) => {
      row.imageUrl = "https://example.test/unowned.png";
    },
  ]) {
    const data = payload();
    change(data.variantsV2[0]);
    const response = await as("post", "/products").send(data);
    assert.ok(
      [400, 422].includes(response.status),
      JSON.stringify(response.body),
    );
  }
  const invalid = payload();
  invalid.variantsV2[1].selections = invalid.variantsV2[0].selections;
  await as("post", "/products").send(invalid).expect(422);
});
test("the database unique multikey index protects SKUs under concurrent product writes", async () => {
  const a = payload(),
    b = payload();
  a.name = `SKU race A ${randomUUID()}`;
  b.name = `SKU race B ${randomUUID()}`;
  b.variantsV2[0].sku = a.variantsV2[0].sku;
  const responses = await Promise.all([
    as("post", "/products").send(a),
    as("post", "/products").send(b),
  ]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
  assert.ok(
    responses
      .find((r) => r.status === 409)
      .body.message.includes("already exists"),
  );
});
test("legacy records stay readable and unrelated saves do not erase legacy, SEO or V2 data", async () => {
  const legacy = await Product.create({
    author: "legacy",
    productId: "OLD",
    serialNumber: `old-${randomUUID()}`,
    productVariants: [
      { variantType: "Color", variants: [{ variantData: "Chrome" }] },
    ],
    prices: { productPrice: 15, shippingPrice: 12 },
    seo: { title: "Original metadata" },
  });
  const original = legacy.toObject();
  await as("get", `/products/admin/${legacy.serialNumber}`).expect(200);
  await as("put", `/products/${legacy.serialNumber}`)
    .send({ prices: { productPrice: 20 } })
    .expect(200);
  let saved = await Product.findById(legacy._id).lean();
  assert.equal(saved.seo.title, "Original metadata");
  assert.equal(saved.prices.shippingPrice, 12);
  assert.equal(saved.productVariants[0].variants[0].variantData, "Chrome");
  const converted = convertLegacy(saved);
  await as("put", `/products/${legacy.serialNumber}`)
    .send({
      ...converted,
      variantSchemaVersion: 2,
      catalogRevision: saved.catalogRevision,
    })
    .expect(200);
  saved = await Product.findById(legacy._id).lean();
  assert.deepEqual(saved.legacyVariantSnapshot, original.productVariants);
  assert.equal(saved.variantsV2[0].trackInventory, false);
  await as("put", `/products/${legacy.serialNumber}`)
    .send({ name: "Renamed", catalogRevision: saved.catalogRevision })
    .expect(200);
  assert.equal((await Product.findById(legacy._id)).variantsV2.length, 1);
});
test("duplicate creates fresh identity, reference, SKU and URL; never copies stock or publication", async () => {
  const data = payload();
  data.variantsV2[0].trackInventory = true;
  data.variantsV2[0].stockQuantity = 20;
  const original = await create({
    ...data,
    status: "published",
    isActive: true,
  });
  const copy = (
    await as(
      "post",
      `/products/admin/${original.serialNumber}/duplicate`,
    ).expect(201)
  ).body.data;
  assert.notEqual(copy._id, original._id);
  assert.notEqual(copy.productId, original.productId);
  assert.notEqual(copy.serialNumber, original.serialNumber);
  assert.notEqual(copy.slug, original.slug);
  assert.equal(copy.status, "draft");
  assert.equal(copy.isActive, false);
  assert.equal(copy.commerce.published, false);
  assert.equal(copy.variantsV2[0].stockQuantity, 0);
  assert.notEqual(copy.variantsV2[0].sku, original.variantsV2[0].sku);
});
test("bulk actions are bounded, permission checked, and report partial failures", async () => {
  const product = await create();
  await as("post", "/products/admin/bulk", viewer)
    .send({ items: [], changes: { isActive: false } })
    .expect(403);
  const response = await as("post", "/products/admin/bulk")
    .send({
      items: [
        {
          serialNumber: product.serialNumber,
          catalogRevision: product.catalogRevision,
        },
        { serialNumber: "missing", catalogRevision: 0 },
      ],
      changes: { isActive: true },
    })
    .expect(200);
  assert.equal(response.body.data.succeeded, 1);
  assert.equal(response.body.data.failed, 1);
  await as("post", "/products/admin/bulk")
    .send({
      items: Array.from({ length: 51 }, (_, i) => ({
        serialNumber: String(i),
        catalogRevision: 0,
      })),
      changes: { isActive: true },
    })
    .expect(400);
  await as("post", "/products", viewer).send(payload()).expect(403);
});
test("admin filters, stock filters, sorting, catalog health and public visibility preserve real contracts", async () => {
  const data = payload();
  data.variantsV2 = data.variantsV2.map((v) => ({
    ...v,
    trackInventory: true,
    stockQuantity: 0,
  }));
  const product = await create(data);
  const response = await as(
    "get",
    `/products/admin?search=${product.productId}&status=draft&hasVariants=true&stock=outOfStock&sortBy=updatedAt&page=1&limit=1`,
  ).expect(200);
  assert.equal(response.body.data.totalCount, 1);
  assert.equal(
    response.body.data.products[0].catalogSummary.stock,
    "outOfStock",
  );
  await request(app).get(`/products/${product.serialNumber}`).expect(404);
  const health = await as("get", "/products/admin/health", viewer).expect(200);
  assert.ok(health.body.data.total >= 1);
});
test("existing transactional inventory keeps both variant representations and revisions synchronized", async () => {
  const data = payload();
  data.variantsV2[0].trackInventory = true;
  data.variantsV2[0].stockQuantity = 10;
  const product = await create({
    ...data,
    status: "published",
    isActive: true,
  });
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(() =>
      inventory.move(
        {
          _id: new mongoose.Types.ObjectId(),
          items: [
            {
              productId: product._id,
              variantId: product.variantsV2[0].id,
              trackStock: true,
              quantity: 2,
            },
          ],
        },
        "RESERVE",
        { uid: admin._id },
        session,
      ),
    );
  } finally {
    await session.endSession();
  }
  const saved = await Product.findById(product._id).lean();
  assert.equal(saved.variantsV2[0].stockQuantity, 8);
  assert.equal(saved.commerce.variants[0].quantity, 8);
  assert.equal(saved.catalogRevision, product.catalogRevision + 1);
  await as("put", `/products/${product.serialNumber}`)
    .send({ name: "Stale", catalogRevision: product.catalogRevision })
    .expect(409);
});
test("real migration dry run makes no writes and repeated conversion is idempotent", async () => {
  const legacy = await Product.create({
    author: "legacy",
    productId: "MIG",
    serialNumber: `migration-${randomUUID()}`,
    productVariants: [
      {
        variantType: "Size",
        variants: [{ variantData: "10 mm" }, { variantData: "20 mm" }],
      },
    ],
  });
  const dry = await migrateVariants({ Product, dryRun: true });
  assert.ok(dry.converted >= 1);
  assert.equal(
    (await Product.findById(legacy._id)).variantSchemaVersion,
    undefined,
  );
  const applied = await migrateVariants({ Product, dryRun: false });
  assert.ok(applied.converted >= 1);
  const saved = await Product.findById(legacy._id).lean();
  assert.equal(saved.variantsV2.length, 2);
  assert.equal(saved.isEcommerce, false);
  assert.equal(saved.status, "draft");
  const repeated = await migrateVariants({ Product, dryRun: false });
  assert.equal(repeated.converted, 0);
});

test("catalog visibility hides ecommerce and both products from every public catalog surface", async () => {
  const catalogProduct = await create({ isEcommerce: false, salesMode: "catalog", status: "published", isActive: true });
  const ecommerce = await create({ salesMode: "ecommerce", status: "published", isActive: true });
  const both = await create({ salesMode: "catalog", status: "published", isActive: true });
  await Product.updateOne({ _id: both._id }, { $set: { salesMode: "both", isEcommerce: false } });
  const legacyFlag = await Product.create({ author: "test", productId: `L-${randomUUID().slice(0, 6)}`, serialNumber: `legacy-${randomUUID()}`, name: "Legacy flag", isEcommerce: true, isActive: true, family: family._id, subFamily: subFamily._id });
  const legacyCatalog = await Product.create({ author: "test", productId: `L-${randomUUID().slice(0, 6)}`, serialNumber: `legacy-${randomUUID()}`, name: "Legacy catalog", isActive: true, family: family._id, subFamily: subFamily._id });
  await Product.collection.updateOne({ _id: legacyCatalog._id }, { $unset: { salesMode: "", isEcommerce: "" } });

  const listed = (await request(app).get("/products?max=100").expect(200)).body.data.products.map((p) => p.serialNumber);
  assert.ok(listed.includes(catalogProduct.serialNumber));
  assert.ok(listed.includes(legacyCatalog.serialNumber));
  for (const hidden of [ecommerce, both, legacyFlag]) {
    assert.ok(!listed.includes(hidden.serialNumber), hidden.serialNumber);
    await request(app).get(`/products/${hidden.serialNumber}`).expect(404);
  }
  const widened = (await request(app).get("/products?isEcommerce=true&max=100").expect(200)).body.data.products;
  assert.ok(widened.every((p) => ![ecommerce.serialNumber, both.serialNumber, legacyFlag.serialNumber].includes(p.serialNumber)));
  const searched = (await request(app).get(`/products?search=${encodeURIComponent(ecommerce.productId)}`).expect(200)).body.data.products;
  assert.equal(searched.length, 0);

  await Product.updateOne({ _id: catalogProduct._id }, { $set: { relatedProducts: [ecommerce._id, legacyCatalog._id] } });
  const related = (await request(app).get(`/products/${catalogProduct.serialNumber}`).expect(200)).body.data.relatedProducts.map((p) => String(p._id));
  assert.deepEqual(related, [String(legacyCatalog._id)]);

  const tree = (await request(app).get("/families").expect(200)).body.data;
  const visibleCount = await Product.countDocuments({ subFamily: subFamily._id, isActive: true, salesMode: { $nin: ["ecommerce", "both"] }, isEcommerce: { $ne: true }, $or: [{ commerce: { $exists: false } }, { commerce: null }, { "commerce.published": true }] });
  const familyRow = tree.families.find((row) => String(row._id) === String(family._id));
  assert.equal(familyRow.productCount, visibleCount);
  assert.equal(familyRow.subFamilies.find((row) => String(row._id) === String(subFamily._id)).productCount, visibleCount);

  const admin = (await as("get", "/products/admin?isEcommerce=true&limit=100").expect(200)).body.data.products.map((p) => p.serialNumber);
  for (const hidden of [ecommerce, both, legacyFlag]) assert.ok(admin.includes(hidden.serialNumber));

  // The dedicated landing lookup still serves the published E-commerce product,
  // with the landing page as its generated canonical URL.
  const origin = process.env.PUBLIC_SITE_ORIGIN;
  process.env.PUBLIC_SITE_ORIGIN = "https://shop.example.test";
  try {
    const landing = (await request(app).get(`/ecommerce/products/${ecommerce.serialNumber}?by=serial`).expect(200)).body.data;
    assert.equal(landing.metadata.canonicalUrl, `https://shop.example.test/products/landing_product/${ecommerce.serialNumber}`);
  } finally {
    if (origin === undefined) delete process.env.PUBLIC_SITE_ORIGIN;
    else process.env.PUBLIC_SITE_ORIGIN = origin;
  }
});

test("optional taxonomy, moving and deleting populated containers preserve product data", async () => {
  const add = async name => (await as("post","/families").send({name}).expect(201)).body.data.family;
  const a = await add("Bathroom"), b = await add("Accessories");
  const child = (await as("post","/families/"+a._id+"/subfamilies").send({name:"Taps"}).expect(201)).body.data.subFamily;
  const input = { family:null,subFamily:null,prices:undefined,isEcommerce:false,isActive:true,status:"published",salesMode:"catalog" };
  const p = await create(input);
  const q = await create({...input,prices:{productPrice:235}});
  assert.equal(p.prices?.productPrice, undefined);
  const stored = () => Product.findById(p._id).lean();
  const edit = await as("put","/products/"+p.serialNumber).send({catalogRevision:0,shortDescription:"Details"}).expect(200);
  assert.equal(edit.body.data.prices?.productPrice, undefined);
  const original = await stored();
  async function move(changes) {
    const docs = await Product.find({_id:{$in:[p._id,q._id]}}).lean();
    const items = docs.map(({serialNumber,catalogRevision})=>({serialNumber,catalogRevision}));
    const result = await as("post","/products/admin/bulk").send({items,changes}).expect(200);
    assert.equal(result.body.data.succeeded,2);
  }
  await move({family:a._id});
  const listing = (await request(app).get("/products?family="+a.slug).expect(200)).body.data.products;
  assert.equal(listing.length,2);
  assert.doesNotMatch(JSON.stringify(listing),/price|commerce|catalogSummary/i);
  await move({subFamily:child._id});
  await as("put","/families/"+a._id).send({name:"Bath"}).expect(200);
  await as("put","/families/subfamilies/"+child._id).send({name:"Kitchen",family:b._id}).expect(200);
  assert.equal(String((await stored()).family),b._id);
  await move({subFamily:null});
  assert.equal(String((await stored()).family),b._id);
  await move({subFamily:child._id});
  await as("delete","/families/subfamilies/"+child._id).expect(200);
  assert.equal((await stored()).subFamily,null);
  assert.equal(String((await stored()).family),b._id);
  const next = (await as("post","/families/"+b._id+"/subfamilies").send({name:"New"}).expect(201)).body.data.subFamily;
  await move({subFamily:next._id});
  await as("delete","/families/"+b._id).expect(200);
  assert.equal(await SubFamily.countDocuments({family:b._id}),0);
  const after = await stored();
  assert.equal(after.family,null);
  assert.equal(after.subFamily,null);
  for(const key of ["slug","name","serialNumber","gallery","status","prices","variantsV2","commerce","salesMode","productId"])
    assert.deepEqual(after[key],original[key],key);
  assert.equal((await Product.findById(q._id)).prices.productPrice,235);
  const detail = (await request(app).get("/products/"+q.slug).expect(200)).body.data;
  assert.equal(detail.prices,undefined);
  assert.equal(detail.variantsV2,undefined);
  await move({family:a._id});
  assert.equal(String((await stored()).family),a._id);
});

test("commerce drafts may omit price, but all enabled variants need effective prices at publication", async()=>{
  const draft = await create({prices:undefined});
  const url="/products/"+draft.serialNumber;
  const publish={status:"published",isActive:true,catalogRevision:0};
  await as("put",url).send(publish).expect(422);
  await as("put",url).send({...publish,prices:{productPrice:500}}).expect(200);
});

test("website content requires permission, validates destinations, prevents stale writes and hides disabled accounts",async()=>{
  const url="/content/page_content/website";
  const body={revision:0,fr:{hero_title:"Accueil"},ar:{site_company:"المؤسسة"},social:{
    Instagram:{url:"https://instagram.com/example",enabled:false},Telegram:{url:"https://t.me/example",enabled:true}
  }};
  await as("put",url,viewer).send(body).expect(403);
  await as("put",url).send({...body,en:{hero_title:"<script>"}}).expect(400);
  await as("put",url).send({...body,settings:{primaryLink:"javascript:alert(1)"}}).expect(400);
  await as("put",url).send({...body,social:{X:{url:"https://x.com.attacker.example/test",enabled:true}}}).expect(400);
  await as("put",url).send(body).expect(200);
  await as("put",url).send(body).expect(409);
  const page=(await request(app).get(url).expect(200)).body.data;
  assert.equal(page.fr.hero_title,"Accueil");
  assert.equal(page.social.Instagram,undefined);
  assert.equal(page.social.Telegram.enabled,true);
  const editor=(await as("get","/content/page_content/admin/website").expect(200)).body.data;
  assert.equal(editor.social.Instagram.enabled,false);
});

test("concurrent assignment and deletion cannot leave dangling references",async()=>{
  const parent=await Family.create({name:"Concurrency"});
  const child=await SubFamily.create({name:"Concurrent",family:parent._id});
  const product=await create({family:null,subFamily:null});
  const [assigned,deleted]=await Promise.all([
    as("post","/families/subfamilies/"+child._id+"/products").send({productIds:[product._id]}),
    as("delete","/families/"+parent._id)
  ]);
  assert.equal(deleted.status,200);
  assert.ok([200,400,422].includes(assigned.status));
  const stored=await Product.findById(product._id);
  assert.equal(stored.family,null);
  assert.equal(stored.subFamily,null);
});

test("existing Sales document and website settings remain independent",async()=>{
  const url="/content/page_content/sales-contact";
  const body={slug:"sales-contact",mainTitle:"Contact",logo:"/logo-white.svg",
    contactSections:[{region:"Alger",maps:"https://maps.google.com/?q=Alger",phones:[{number:"0123456789"}]}],
    salesData:[{title:"Sales",phones:["0123456789"]}]};
  await as("put",url).send(body).expect(200);
  const page=(await request(app).get(url).expect(200)).body.data;
  assert.equal(page.salesData[0].phones[0],"0123456789");
  assert.equal(page.website,undefined);
});

test("published commerce can use overrides without a base and rejects partial coverage",async()=>{
  const rows=generateCombinations(options).variants;
  rows[0].priceOverride=42;
  const sale={...payload(),prices:undefined,variantsV2:rows,status:"published",isActive:true};
  await as("post","/products").send(sale).expect(422);
  rows[1].priceOverride=73;
  const product=await create(sale);
  const landing=await request(app).get("/ecommerce/products/"+product.serialNumber).expect(200);
  assert.deepEqual(landing.body.data.variants.map(v=>v.price),[42,73]);
  const listing=await request(app).get("/ecommerce/products").expect(200);
  assert.doesNotMatch(JSON.stringify(listing.body.data.products),/prices|priceOverride|unitPrice/);
  await as("get","/products/admin/health").expect(200);
});
