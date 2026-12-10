/**
 * Backfill organizerSnapshot / billingSnapshot on ledger rows written before
 * phase 5 (Logging Schema v17 Party 2 and 3). Dry run by default.
 *
 *   purchase rows (ordering / reservation / ticketing / subscription payments):
 *     built from today's organizer and checkout billing data, the closest
 *     available record of the parties at capture
 *   reverse rows: copied from the original they reverse
 *
 * Only rows without a snapshot are touched; nothing else changes.
 *
 * Usage:  NODE_ENV=prodtest node backend/scripts/backfillPartySnapshots.js [--apply]
 */
const path = require("path");
const NODE_ENV = process.env.NODE_ENV || "dev";
require("dotenv").config({ path: path.join(__dirname, "..", "..", `.env.${NODE_ENV}`), override: true });
require("module-alias/register");
const mongoose = require("mongoose");

const APPLY = process.argv.includes("--apply");
const PURCHASE_TYPES = ["ordering_purchase", "reservation_purchase", "ticketing_purchase", "subscription_payment"];

(async () => {
  await mongoose.connect(process.env.BASE_URL);
  require("../models/UserModel");
  const PaymentLedgerEntry = require("../commonModules/paymentsIntegrations/ledger/PaymentLedgerEntry.model");
  const { buildPartySnapshots } = require("../commonModules/paymentsIntegrations/ledger/partySnapshots");
  const out = { apply: APPLY, db: mongoose.connection.name, purchase: { missing: 0, filled: 0, noData: 0 }, reverse: { missing: 0, filled: 0, originalWithout: 0 }, sample: null };
  try {
    const missing = { $or: [{ organizerSnapshot: { $exists: false } }, { billingSnapshot: { $exists: false } }] };
    const purchases = await PaymentLedgerEntry.find({ transactionType: { $in: PURCHASE_TYPES }, ...missing }).lean();
    out.purchase.missing = purchases.length;
    for (const row of purchases) {
      const snaps = await buildPartySnapshots(row);
      const $set = {};
      if (!row.organizerSnapshot && snaps.organizerSnapshot) $set.organizerSnapshot = snaps.organizerSnapshot;
      if (!row.billingSnapshot && snaps.billingSnapshot) $set.billingSnapshot = snaps.billingSnapshot;
      if (!Object.keys($set).length) {
        out.purchase.noData += 1;
        continue;
      }
      if (!out.sample) out.sample = { entry: String(row._id), module: row.module, ...$set };
      if (APPLY) await PaymentLedgerEntry.updateOne({ _id: row._id }, { $set });
      out.purchase.filled += 1;
    }

    const reverses = await PaymentLedgerEntry.find({ refund: { $exists: true }, linkedEntryId: { $ne: null }, ...missing }).select("linkedEntryId organizerSnapshot billingSnapshot").lean();
    out.reverse.missing = reverses.length;
    for (const r of reverses) {
      // In a dry run the original may only be filled in memory above: read it as it would be.
      const original = await PaymentLedgerEntry.findById(r.linkedEntryId).lean();
      let { organizerSnapshot, billingSnapshot } = original || {};
      if (!APPLY && original && (!organizerSnapshot || !billingSnapshot)) ({ organizerSnapshot, billingSnapshot } = await buildPartySnapshots(original));
      const $set = {};
      if (!r.organizerSnapshot && organizerSnapshot) $set.organizerSnapshot = organizerSnapshot;
      if (!r.billingSnapshot && billingSnapshot) $set.billingSnapshot = billingSnapshot;
      if (!Object.keys($set).length) {
        out.reverse.originalWithout += 1;
        continue;
      }
      if (APPLY) await PaymentLedgerEntry.updateOne({ _id: r._id }, { $set });
      out.reverse.filled += 1;
    }
    console.log(JSON.stringify(out, null, 2));
  } finally {
    await mongoose.disconnect();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
