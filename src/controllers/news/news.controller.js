const mongoose = require('mongoose');
const News = require('../../models/news.model');
const NewsRevision = require('../../models/newsRevision.model');
const Product = require('../../models/product.model');
const { publicCatalogFilter } = require('../../services/products/visibility');
const publicRelated = () => ({
  path: 'relatedProducts', match: publicCatalogFilter(),
  select: 'name productId serialNumber slug gallery shortDescription',
});
const User = require('../../models/user.model');
const Event = require('../../models/event.model');
const returnResponse = require('../../utils/responseHandler');
const { SUCCESS, ERRORS } = require('../../config/messages');
const CostumeExption = require('../../utils/CostumeException');
const { logActivity, logUpdateActivity } = require('../../utils/logger');
const { buildEntityDetails, plain } = require('../../utils/audit');
const sanitizeNewsHtml = require('../../utils/sanitizeNewsHtml');
const { emitBusinessEvent } = require('../../services/analytics/tracking');
const { metadata, renderArticleHTML, publicOrigin } = require('../../services/newsMetadata');

const EDITABLE_FIELDS = ['title', 'excerpt', 'content', 'coverImage', 'category', 'tags', 'status', 'publishedAt', 'isFeatured', 'relatedProducts'];
const AUTOSAVE_FIELDS = EDITABLE_FIELDS.filter((field) => !['status', 'publishedAt'].includes(field));
const generateSlug = (text) => String(text || '').toLowerCase().trim().replace(/\s+/g, '-').replace(/[^\w-]+/g, '').replace(/--+/g, '-');

async function ensureRelatedProducts(ids = []) {
  if (!ids.length) return [];
  if (ids.some((id) => !mongoose.isValidObjectId(id))) throw new CostumeExption(ERRORS.INVALID.msg, 422, ERRORS.INVALID.key, { message: 'invalid_related_product' });
  const uniqueIds = [...new Set(ids.map(String))];
  const products = await Product.find({ _id: { $in: uniqueIds } }).select('_id').lean();
  if (products.length !== uniqueIds.length) throw new CostumeExption(ERRORS.INVALID.msg, 422, ERRORS.INVALID.key, { message: 'invalid_related_product' });
  return products.map((product) => product._id);
}

function snapshot(article) {
  const raw = article.toObject ? article.toObject() : article;
  return Object.fromEntries(EDITABLE_FIELDS.concat(['slug', 'author', 'seoTitle', 'seoDescription', 'canonicalUrl']).filter((field) => raw[field] !== undefined).map((field) => [field, raw[field]]));
}

async function createRevision(article, userId, reason = 'manual_save') {
  const latest = await NewsRevision.findOne({ article: article._id }).sort({ version: -1 }).select('version').lean();
  return NewsRevision.create({ article: article._id, version: (latest?.version || 0) + 1, editor: userId, reason, snapshot: snapshot(article) });
}

async function applyPayload(article, payload, fields = EDITABLE_FIELDS) {
  for (const field of fields) {
    if (payload[field] !== undefined && field !== 'relatedProducts') {
      article[field] = field === 'content' ? sanitizeNewsHtml(payload[field]) : payload[field];
    }
  }
  if (payload.relatedProducts !== undefined && fields.includes('relatedProducts')) article.relatedProducts = await ensureRelatedProducts(payload.relatedProducts);
  if (!article.slug && payload.title !== undefined) article.slug = generateSlug(payload.title);
}

function publicFilter() {
  return { $or: [{ status: 'published' }, { status: 'scheduled', publishedAt: { $lte: new Date() } }] };
}

async function withInlineProducts(article, publicOnly = false) {
  const raw = article.toObject ? article.toObject() : article;
  const ids = [...new Set([...String(raw.content || '').matchAll(/data-content-type="product"\s+data-payload="([^"]+)"/g)].map((match) => {
    try { return JSON.parse(decodeURIComponent(match[1])).id; } catch { return ''; }
  }).filter((id) => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id)))];
  const inlineProducts = ids.length ? await Product.find({ _id: { $in: ids }, ...(publicOnly ? publicCatalogFilter() : {}) }).select('name serialNumber slug gallery shortDescription').lean() : [];
  return { ...raw, inlineProducts };
}

const createNews = async (req, res, next) => {
  try {
    const news = new News({ author: req.user.email || 'Admin', authorUser: req.user.uid, status: 'draft' });
    await applyPayload(news, req.body);
    if (news.status === 'published') news.publishedAt = new Date();
    await news.save();
    await createRevision(news, req.user.uid, news.status === 'published' ? 'publish' : 'manual_save');
    await logActivity(req, 'CREATE', 'News', news._id, buildEntityDetails('News', news, `Created article ${news.title}`));
    await emitBusinessEvent('article_created', 'article', news._id, 'created', {}, { userId: req.user.uid }).catch(() => null);
    if (news.status === 'published') await emitBusinessEvent('article_published', 'article', news._id, 'created', {}, { userId: req.user.uid }).catch(() => null);
    return returnResponse(res, SUCCESS.RESOURCES_CREATED, news);
  } catch (err) { next(err); }
};

const getAllNews = async (req, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 10));
    const admin = Boolean(req.user);
    const query = admin ? {} : publicFilter();
    if (admin && req.query.status) query.status = req.query.status;
    if (req.query.category) query.category = req.query.category;
    if (admin && req.query.author) query.authorUser = req.query.author;
    if (req.query.tags) query.tags = { $in: String(req.query.tags).split(',').map((tag) => tag.trim()).filter(Boolean) };
    if (req.query.featured === 'true') query.isFeatured = true;
    if (req.query.featured === 'false') query.isFeatured = false;
    if (req.query.from || req.query.to) {
      query.updatedAt = {};
      if (req.query.from) query.updatedAt.$gte = new Date(req.query.from);
      if (req.query.to) query.updatedAt.$lte = new Date(req.query.to);
    }
    if (req.query.search) query.$text = { $search: String(req.query.search).slice(0, 150) };

    const find = News.find(query, admin ? undefined : '-authorUser')
      .populate(admin ? { path:'relatedProducts', select:'name serialNumber slug gallery shortDescription' } : publicRelated());
    if (admin) find.populate('authorUser', 'fullName email');
    const [news, count, counts, filterOptions] = await Promise.all([
      find.sort(req.query.search ? { score: { $meta: 'textScore' } } : { publishedAt: -1, updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      News.countDocuments(query),
      admin ? News.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]) : Promise.resolve([]),
      admin ? Promise.all([News.distinct('category'), User.find({ role: { $in: ['admin', 'super_admin'] } }).select('fullName email').sort({ fullName: 1 }).lean()]) : Promise.resolve([[], []]),
    ]);
    if (admin && news.length) {
      const views = await Event.aggregate([{ $match: { type: 'article_view', 'meta.article_id': { $in: news.map((item) => String(item._id)) } } }, { $group: { _id: '$meta.article_id', count: { $sum: 1 }, visitors: { $addToSet: '$visitor_id' } } }]);
      const viewMap = Object.fromEntries(views.map((item) => [item._id, { views: item.count, uniqueReaders: item.visitors.filter(Boolean).length }]));
      news.forEach((item) => Object.assign(item, viewMap[String(item._id)] || { views: 0, uniqueReaders: 0 }));
    }
    return returnResponse(res, SUCCESS.RESOURCES_FOUND, { news, totalPages: Math.ceil(count / limit), currentPage: page, totalItems: count, counts: admin ? Object.fromEntries(counts.map((item) => [item._id, item.count])) : undefined, filters: admin ? { categories: filterOptions[0].filter(Boolean).sort(), authors: filterOptions[1] } : undefined });
  } catch (err) { next(err); }
};

const getNewsBySlug = async (req, res, next) => {
  try {
    const news = await News.findOne({ slug: req.params.slug, ...publicFilter() }).select('-authorUser').populate(publicRelated());
    if (!news) return res.status(404).json({ success: false, message: 'News article not found' });
    const article = await withInlineProducts(news, true);
    return returnResponse(res, SUCCESS.RESOURCES_FOUND, { ...article, metadata: metadata(article) });
  } catch (err) { next(err); }
};

const getAdminNewsById = async (req, res, next) => {
  try {
    const news = await News.findById(req.params.id).select('-__v').populate('authorUser', 'fullName email').populate('relatedProducts', 'name serialNumber slug gallery shortDescription prices');
    if (!news) throw new CostumeExption(ERRORS.NOT_FOUND.msg, 404);
    return returnResponse(res, SUCCESS.RESOURCES_FOUND, await withInlineProducts(news));
  } catch (err) { next(err); }
};

const updateNews = async (req, res, next) => {
  try {
    const news = await News.findById(req.params.id);
    if (!news) throw new CostumeExption(ERRORS.NOT_FOUND.msg, 404);
    const before = news.toObject();
    const previousStatus = news.status;
    await applyPayload(news, req.body);
    if (news.status === 'published' && previousStatus !== 'published') news.publishedAt = new Date();
    await news.save();
    const reason = news.status === 'published' && previousStatus !== 'published' ? 'publish' : 'manual_save';
    await createRevision(news, req.user.uid, reason);
    await logUpdateActivity(req, 'UPDATE', 'News', news._id, before, news, `Updated article ${news.title}`);
    if (before.status !== news.status) {
      const eventName = { review: 'article_submitted_for_review', published: 'article_published', archived: 'article_archived' }[news.status];
      if (eventName) await emitBusinessEvent(eventName, 'article', news._id, news.updatedAt.getTime(), {}, { userId: req.user.uid }).catch(() => null);
    }
    return returnResponse(res, SUCCESS.RESOURCES_UPDATED, news);
  } catch (err) { next(err); }
};

const autosaveNews = async (req, res, next) => {
  try {
    const news = await News.findById(req.params.id);
    if (!news) throw new CostumeExption(ERRORS.NOT_FOUND.msg, 404);
    const before = news.toObject();
    const status = news.status;
    await applyPayload(news, req.body, AUTOSAVE_FIELDS);
    news.status = status;
    await news.save();
    await logUpdateActivity(req, 'UPDATE', 'News', news._id, before, news, `Autosaved article ${news.title}`);
    return returnResponse(res, SUCCESS.RESOURCES_UPDATED, { _id: news._id, updatedAt: news.updatedAt, status: news.status });
  } catch (err) { next(err); }
};

const listRevisions = async (req, res, next) => {
  try {
    const revisions = await NewsRevision.find({ article: req.params.id }).select('-snapshot').populate('editor', 'fullName email').sort({ version: -1 }).lean();
    return returnResponse(res, SUCCESS.RESOURCES_FOUND, revisions);
  } catch (err) { next(err); }
};

const getRevision = async (req, res, next) => {
  try {
    const revision = await NewsRevision.findOne({ _id: req.params.revisionId, article: req.params.id }).populate('editor', 'fullName email');
    if (!revision) throw new CostumeExption(ERRORS.NOT_FOUND.msg, 404);
    return returnResponse(res, SUCCESS.RESOURCES_FOUND, { ...revision.toObject(), snapshot: await withInlineProducts(revision.snapshot) });
  } catch (err) { next(err); }
};

const restoreRevision = async (req, res, next) => {
  try {
    const [news, revision] = await Promise.all([News.findById(req.params.id), NewsRevision.findOne({ _id: req.params.revisionId, article: req.params.id })]);
    if (!news || !revision) throw new CostumeExption(ERRORS.NOT_FOUND.msg, 404);
    const before = news.toObject();
    await applyPayload(news, revision.snapshot);
    await news.save();
    await createRevision(news, req.user.uid, 'restore');
    await logUpdateActivity(req, 'UPDATE', 'News', news._id, before, news, `Restored article ${news.title} to revision ${revision.version}`);
    await emitBusinessEvent('article_restored', 'article', news._id, `${news.updatedAt.getTime()}:${revision.version}`, {}, { userId: req.user.uid }).catch(() => null);
    return returnResponse(res, SUCCESS.RESOURCES_UPDATED, news);
  } catch (err) { next(err); }
};

const bulkUpdateNews = async (req, res, next) => {
  try {
    const { ids, action } = req.body;
    const articles = await News.find({ _id: { $in: ids } });
    const beforeById = new Map(articles.map((article) => [String(article._id), plain(article)]));
    for (const article of articles) {
      if (action === 'publish') { article.status = 'published'; article.publishedAt = new Date(); }
      if (action === 'archive') article.status = 'archived';
      if (action === 'unfeature') article.isFeatured = false;
      await article.save();
      await createRevision(article, req.user.uid, action === 'publish' ? 'publish' : 'manual_save');
    }
    for (const article of articles) await logUpdateActivity(req, 'UPDATE', 'News', article._id, beforeById.get(String(article._id)), article, `Bulk ${action} article ${article.title}`);
    for (const article of articles) if (action === 'publish' && beforeById.get(String(article._id))?.status !== 'published') await emitBusinessEvent('article_published', 'article', article._id, article.updatedAt.getTime(), {}, { userId: req.user.uid }).catch(() => null);
    return returnResponse(res, SUCCESS.RESOURCES_UPDATED, { updated: articles.length });
  } catch (err) { next(err); }
};

const deleteNews = async (req, res, next) => {
  try {
    const news = await News.findById(req.params.id);
    if (!news) throw new CostumeExption(ERRORS.NOT_FOUND.msg, 404);
    await NewsRevision.deleteMany({ article: news._id });
    await news.deleteOne();
    await logActivity(req, 'DELETE', 'News', news._id, buildEntityDetails('News', news, `Deleted article ${news.title}`, { deleted: true }));
    return returnResponse(res, SUCCESS.RESOURCES_DELETED);
  } catch (err) { next(err); }
};

module.exports = { createNews, getAllNews, getNewsBySlug, getAdminNewsById, updateNews, autosaveNews, listRevisions, getRevision, restoreRevision, bulkUpdateNews, deleteNews };

module.exports.publicHTML = async (req, res, next) => {
  try {
    const article = await News.findOne({ slug: String(req.params.slug).slice(0, 250), ...publicFilter() }).select('-authorUser').lean();
    res.set('Cache-Control', 'no-store');
    if (!article) return res.status(404).set('X-Robots-Tag', 'noindex,nofollow').type('html').send('<!doctype html><html><head><meta name="robots" content="noindex,nofollow"><title>Article unavailable</title></head><body><main><h1>Article unavailable</h1><a href="/news">News</a></main></body></html>');
    const origin = publicOrigin(true);
    const shell = await fetch(new URL('/index.html', origin), { signal: AbortSignal.timeout(8000), redirect: 'error' });
    if (!shell.ok) throw new Error('Public HTML shell unavailable');
    const template = await shell.text();
    if (!template.includes('</head>') || !/id=["']root["']/.test(template)) throw new Error('Invalid public HTML shell');
    return res.type('html').send(renderArticleHTML(template, article));
  } catch (error) { error.statusCode ||= 503; next(error); }
};
