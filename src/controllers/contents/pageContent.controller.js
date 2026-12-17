const PageContent = require("../../models/page_content.model");
const Family = require("../../models/family.model");
const schemas = require("../../middlewares/validators/schemas/website");
const { logActivity, logUpdateActivity } = require("../../utils/logger");
const { buildEntityDetails } = require("../../utils/audit");
const errorHandler = require("../../utils/error.middleware");

async function getPageContent(req, res) {
  try {
    const slug = req.params.slug;
    const page = await PageContent.findOne({ slug }).lean();
    if (slug === "website") {
      // Carry forward the existing storefront number until an administrator changes or removes it.
      const data = page?.website || {
        revision: 0,
        social: {
          WhatsApp: { url: "https://wa.me/213557431992", enabled: true },
        },
      };
      if (!req.contentAdmin && data.social) {
        data.social = Object.fromEntries(
          Object.entries(data.social)
            .filter(([, entry]) => entry.enabled)
            .map(([name, { url }]) => [name, { enabled: true, url }]),
        );
      }
      res.set("Cache-Control", "private, no-cache");
      return res.json({ success: true, data });
    }
    if (!page)
      return res
        .status(404)
        .json({ success: false, message: "Page not found" });
    const { mainTitle, subTitle, logo, contactSections, salesData } = page;
    return res.json({
      success: true,
      data: { slug, mainTitle, subTitle, logo, contactSections, salesData },
    });
  } catch (error) {
    return errorHandler(res, error);
  }
}

async function updatePageContent(req, res) {
  try {
    const { slug } = req.params;
    const website = slug === "website";
    if (!website && slug !== "sales-contact") return res.sendStatus(404);
    const { value, error } = (
      website ? schemas.website : schemas.sales
    ).validate(req.body);
    if (error) return res.status(400).json({ message: error.message });

    const before = await PageContent.findOne({ slug }).lean();
    const criteria = { slug };
    if (website) {
      if ((before?.website?.revision || 0) !== value.revision)
        return res.sendStatus(409);
      if (before?.website) criteria["website.revision"] = value.revision;
      if (
        value.settings?.featured &&
        !(await Family.exists({ _id: value.settings.featured, isActive: true }))
      ) {
        if (value.settings.featured !== before?.website?.settings?.featured)
          return res.status(400).json({ message: "Invalid featured family" });
        delete value.settings.featured;
      }
      value.revision++;
    }
    const updated = await PageContent.findOneAndUpdate(
      criteria,
      { $set: website ? { website: value } : value },
      { new: true, runValidators: true, upsert: !before },
    );
    if (!updated) return res.sendStatus(409);
    if (before)
      await logUpdateActivity(
        req,
        "UPDATE",
        "PageContent",
        updated._id,
        before,
        updated,
        "Updated " + slug,
      );
    else
      await logActivity(
        req,
        "CREATE",
        "PageContent",
        updated._id,
        buildEntityDetails("PageContent", updated, "Created " + slug),
      );
    return res.json({
      success: true,
      data: website ? updated.website : updated,
    });
  } catch (error) {
    if (error.code === 11000) return res.sendStatus(409);
    return errorHandler(res, error);
  }
}
module.exports = { updatePageContent, getPageContent };
