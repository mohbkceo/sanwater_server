# Catalog classification and website settings

## Deployment

Use a MongoDB replica set or sharded cluster with transaction support, as required for checkout. Deploy the API before the new editor and refresh cached catalog responses. No migration, reseed, SKU conversion or price cleanup is needed. Legacy category metadata and slugs remain stored. Missing prices stay absent or null. Existing amounts, including 1509 and explicit zero overrides, retain their meaning.

## Classification

Both public and admin trees sort alphabetically. Public navigation includes active containers. Product visibility follows the product's activation, publication and sales channel in `services/products/visibility.js`. Family queries and counts include direct assignments and descendants. A disabled category cannot be selected in public filters. A public product can still appear in global results.

- Read the public tree at `GET /families` or a branch at `GET /families/:slug`. Protected `GET /families/admin` adds the unassigned count.
- Use `POST /families` or `POST /families/:familyId/subfamilies` with a name and optional image. A rename via PUT retains the generated slug. The subfamily update endpoint accepts a new parent ID in `family`.
- Find products with `GET /products/admin?assignment=unassigned` or filter with family and subFamily slugs or IDs.
- Send up to 50 serial number and catalog revision pairs in `items` to `POST /products/admin/bulk`. Check each result for conflicts. Each item uses optimistic concurrency. Existing subfamily membership endpoints accept up to 200 product IDs in one transaction.

| Desired placement | Bulk changes |
| --- | --- |
| Subfamily with inferred parent | `{"subFamily":"<id>"}` |
| Directly in one family | `{"family":"<id>","subFamily":null}` |
| Keep each existing parent | `{"subFamily":null}` |
| Unassigned | `{"family":null,"subFamily":null}` |

Classification writes use cookie authentication, CSRF checks and `products.manage`. Assignments lock destination documents inside the transaction to conflict with concurrent deletion or movement. A subfamily move updates attached product parents. DELETE on `/families/subfamilies/:id` clears only child references. DELETE on `/families/:id` removes containers, clears both product references and releases a featured-family selection. These operations increment product catalog revisions and preserve commerce revisions. Neither endpoint accepts passwords or replacements.

## Website content

`GET /content/page_content/website` returns one revalidated public document. The existing WhatsApp destination is the initial setting. Disabled accounts are omitted. Editors with `content.manage` read the full document at `GET /content/page_content/admin/website` and PUT it to `/content/page_content/website` with its current revision and CSRF token. A conflicting save returns 409. Each save publishes immediately. Keep the field allowlist in `middlewares/validators/schemas/website.js` aligned with the frontend's `siteFields.js`. The separate `sales-contact` document remains authoritative for offices and sales numbers.

Public product lists, details, news references and the commerce directory omit prices. Only the dedicated commerce detail endpoint, checkout operations and authorized administrative views need pricing.
