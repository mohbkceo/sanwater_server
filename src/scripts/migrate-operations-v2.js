/**
 * Operations V2 backfill (optional, idempotent, dry run by default).
 *
 * The application works without running this: every new order dimension has
 * a legacy fallback (services/ecommerce/dimensions.js). Running it stores the
 * derived values so filters use indexes and gives existing administrators the
 * new Operations V2 permissions that match what they can already do.
 *
 * What it writes (only where the field is missing; nothing is overwritten):
 *  - orders: confirmation.status, confirmation.lastAttemptAt, returnState
 *  - users (with --permissions): new permissions derived from existing ones
 *      ecommerce.ship                          -> ecommerce.returns
 *      ecommerce.payment + ecommerce.reports   -> ecommerce.finance
 *      products.manage                         -> ecommerce.discounts
 *      ecommerce.reports or analytics.marketing.view -> ecommerce.marketing
 *    Super administrators already have every permission and are skipped.
 *
 * Usage:
 *   node src/scripts/migrate-operations-v2.js                 # report only
 *   node src/scripts/migrate-operations-v2.js --apply         # write orders
 *   node src/scripts/migrate-operations-v2.js --apply --permissions
 */
const path = require("path");
const mongoose = require("mongoose");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env") });
const { storedConfirmationOf, returnOf } = require("../services/ecommerce/dimensions");

const GRANTS = [
  { add: "ecommerce.returns", when: (p) => p.includes("ecommerce.ship") },
  { add: "ecommerce.finance", when: (p) => p.includes("ecommerce.payment") && p.includes("ecommerce.reports") },
  { add: "ecommerce.discounts", when: (p) => p.includes("products.manage") },
  { add: "ecommerce.marketing", when: (p) => p.includes("ecommerce.reports") || p.includes("analytics.marketing.view") },
];

/** Pure planning step (exported for tests): the $set for one order, or null. */
function orderChanges(order) {
  const set = {};
  if (!order.confirmation?.status) set["confirmation.status"] = storedConfirmationOf(order);
  const last = (order.confirmation?.attempts || []).at(-1);
  if (!order.confirmation?.lastAttemptAt && last?.at) set["confirmation.lastAttemptAt"] = last.at;
  if (!order.returnState) set.returnState = returnOf({ ...order, returnState: "NONE" });
  return Object.keys(set).length ? set : null;
}
function permissionChanges(user) {
  if (user.role === "super_admin") return null;
  const current = user.permissions || [];
  const add = GRANTS.filter((g) => g.when(current) && !current.includes(g.add)).map((g) => g.add);
  return add.length ? add : null;
}

async function run({ apply, permissions, db }) {
  const ordersCol = db.collection("ecommerceorders");
  const cursor = ordersCol.find(
    { $or: [{ "confirmation.status": { $exists: false } }, { returnState: { $exists: false } }, { "confirmation.lastAttemptAt": { $exists: false }, "confirmation.attempts.0": { $exists: true } }] },
    { projection: { commercialStatus: 1, confirmation: 1, returnState: 1, inventoryState: 1 } },
  );
  let planned = 0;
  const batch = [];
  const flush = async () => {
    if (apply && batch.length) await ordersCol.bulkWrite(batch.splice(0), { ordered: false });
    else batch.length = 0;
  };
  for await (const order of cursor) {
    const set = orderChanges(order);
    if (!set) continue;
    planned += 1;
    // Only fields that are still missing, so a concurrent write is never undone.
    const guard = Object.fromEntries(Object.keys(set).map((k) => [k, { $exists: false }]));
    batch.push({ updateOne: { filter: { _id: order._id, ...guard }, update: { $set: set } } });
    if (batch.length >= 500) await flush();
  }
  await flush();
  console.log(`${apply ? "Updated" : "Would update"} ${planned} order(s).`);

  if (permissions) {
    const users = await db.collection("users").find({}, { projection: { email: 1, role: 1, permissions: 1 } }).toArray();
    let count = 0;
    for (const user of users) {
      const add = permissionChanges(user);
      if (!add) continue;
      count += 1;
      console.log(`${apply ? "Granting" : "Would grant"} ${user.email}: ${add.join(", ")}`);
      if (apply) await db.collection("users").updateOne({ _id: user._id }, { $addToSet: { permissions: { $each: add } } });
    }
    console.log(`${apply ? "Updated" : "Would update"} ${count} administrator(s).`);
  }
  return planned;
}

if (require.main === module) {
  const apply = process.argv.includes("--apply");
  const permissions = process.argv.includes("--permissions");
  (async () => {
    if (!process.env.MONGO_URI) throw new Error("MONGO_URI environment variable is required.");
    await mongoose.connect(process.env.MONGO_URI);
    console.log(apply ? "Applying Operations V2 backfill." : "Dry run: nothing will be written (add --apply).");
    await run({ apply, permissions, db: mongoose.connection.db });
    await mongoose.disconnect();
  })().catch((error) => {
    console.error("Migration failed:", error);
    process.exit(1);
  });
}

module.exports = { run, orderChanges, permissionChanges, GRANTS };
