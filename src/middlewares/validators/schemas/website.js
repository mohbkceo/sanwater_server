const Joi = require("joi");
const text = Joi.string()
  .trim()
  .max(4000)
  .pattern(/^[^<>]*$/)
  .allow("");
const https = Joi.string()
  .uri({ scheme: ["https"] })
  .max(2048)
  .custom((value, helpers) => {
    const url = new URL(value);
    return url.username || url.password ? helpers.error("any.invalid") : value;
  });
const link = Joi.alternatives(
  https,
  Joi.string().pattern(/^\/(?!\/)[a-zA-Z0-9/_?=&.#%-]*$/),
).allow("");
const hosts = {
  Facebook: ["facebook.com", "fb.me"],
  Instagram: ["instagram.com"],
  LinkedIn: ["linkedin.com"],
  TikTok: ["tiktok.com"],
  YouTube: ["youtube.com", "youtu.be"],
  WhatsApp: ["wa.me", "whatsapp.com"],
  X: ["x.com", "twitter.com"],
  Telegram: ["telegram.me", "t.me"],
  Pinterest: ["pinterest.com", "pin.it"],
  Snapchat: ["snapchat.com"],
};
const social = Object.fromEntries(
  Object.entries(hosts).map(([name, domains]) => [
    name,
    Joi.object({
      enabled: Joi.boolean().strict().required(),
      url: https
        .custom((value, helpers) => {
          const { hostname, pathname } = new URL(value);
          if (
            !domains.some(
              (domain) =>
                hostname === domain || hostname.endsWith("." + domain),
            ) ||
            pathname === "/"
          )
            return helpers.error("any.invalid");
          if (
            name === "WhatsApp" &&
            hostname === "wa.me" &&
            !/^\/(?:[1-9]\d{6,14}|message\/[A-Za-z0-9]+)\/?$/.test(pathname)
          )
            return helpers.error("any.invalid");
          return value;
        })
        .required(),
    }),
  ]),
);
const keys = [
  "site_name",
  "logoAlt",
  "whiteLogoAlt",
  "faviconAlt",
  "hero_badge",
  "hero_title",
  "hero_subtitle",
  "heroImageAlt",
  "hero_primary",
  "hero_cta",
  "site_collection",
  "about_badge",
  "about_title",
  "about_description",
  "preview1Alt",
  "preview2Alt",
  "preview3Alt",
  "contact_title",
  "contact_help_text",
  "featureImageAlt",
  "why_choose_us_title",
  "why_choose_us_description",
  "why_choose_us_premium_quality_title",
  "why_choose_us_premium_quality_description",
  "why_choose_us_specialized_expertise_title",
  "why_choose_us_specialized_expertise_description",
  "why_choose_us_modern_designs_title",
  "why_choose_us_modern_designs_description",
  "why_choose_us_competitive_value_title",
  "why_choose_us_competitive_value_description",
  "why_choose_us_testimonial_badge",
  "why_choose_us_testimonial_heading",
  "site_reviews",
  "site_client1",
  "site_role1",
  "site_feedback1",
  "avatar1Alt",
  "site_client2",
  "site_role2",
  "site_feedback2",
  "avatar2Alt",
  "site_client3",
  "site_role3",
  "site_feedback3",
  "avatar3Alt",
  "site_client4",
  "site_role4",
  "site_feedback4",
  "avatar4Alt",
  "site_aboutTitle",
  "site_intro",
  "aboutImageAlt",
  "site_history",
  "site_company",
  "site_mission",
  "site_vision",
  "site_values",
  "site_certificates",
  "about_years_experience",
  "about_quality_freshness",
  "about_experience_desc",
  "about_satisfaction_desc",
  "products_title",
  "products_description",
  "catalogImageAlt",
  "site_sales",
  "why_choose_us_get_a_quote",
  "site_quote",
  "whatsapp_default_message",
  "site_hours",
  "nav_products",
  "nav_about",
  "nav_news",
  "nav_hiring",
  "nav_contact",
  "site_footer",
  "footer_all_rights_reserved",
  "hiring_careers_at_sanwater",
  "hiring_hero_title",
  "hiring_hero_description",
  "news_title",
  "news_description",
];
const locale = Joi.object(Object.fromEntries(keys.map((key) => [key, text])));
const mail = Joi.string()
  .email({ tlds: { allow: false } })
  .allow("");
const images =
  "logo whiteLogo favicon heroImage preview1 preview2 preview3 featureImage aboutImage catalogImage avatar1 avatar2 avatar3 avatar4".split(
    " ",
  );
const website = Joi.object({
  revision: Joi.number().integer().min(0).required(),
  fr: locale,
  en: locale,
  ar: locale,
  social: Joi.object(social),
  hidden: Joi.object(
    Object.fromEntries(
      ["home", "reviews", "highlights", "about", "featured", "contact"].map(
        (key) => [key, Joi.boolean().strict()],
      ),
    ),
  ),
  settings: Joi.object({
    ...Object.fromEntries(images.map((name) => [name, https.allow("")])),
    primaryLink: link,
    secondaryLink: link,
    contactLink: link,
    phone: Joi.string()
      .pattern(/^\+?[\d ()-]{6,24}$/)
      .allow(""),
    email: mail,
    hrEmail: mail,
    salesEmail: mail,
    years: Joi.number().integer().min(0).max(999).allow(""),
    quality: Joi.number().min(0).max(100).allow(""),
    featured: Joi.string().hex().length(24).allow(""),
  }),
}).required();
const sales = Joi.object({
  slug: Joi.valid("sales-contact"),
  mainTitle: text,
  subTitle: text,
  logo: link,
  salesData: Joi.array().items(
    Joi.object({ title: text, phones: Joi.array().items(text) }),
  ),
  contactSections: Joi.array().items(
    Joi.object({
      region: text,
      companies: Joi.array().items(text),
      address: text,
      maps: https.allow(""),
      gradient: text,
      phones: Joi.array().items(Joi.object({ label: text, number: text })),
    }),
  ),
}).required();
module.exports = { website, sales };
