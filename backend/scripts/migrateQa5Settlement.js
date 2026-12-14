#!/usr/bin/env node
/**
 * Q&A-5 #11 and #12 — existing ledger rows.
 *
 *   1. Off-app payments the system wrote EXCLUDED / OFF_APP_PAYMENT become
 *      PENDING on the off-app track: nothing is paid out (the off-app channel
 *      keeps them out of the in-app payout run), but the commission on them is
 *      still charged. Rows a superadmin excluded by hand, or already in a
 *      statement, are left alone.
 *   2. Ticket purchases still HELD after their event ended become PENDING
 *      (eligible). The settlement cron does the same every 15 minutes.
 *
 * Usage:  NODE_ENV=dev node backend/scripts/migrateQa5Settlement.js [--apply]
 * Without --apply it only reports what it would change (dry run).
 */
const path = require("path");
const NODE_ENV = process.env.NODE_ENV || "dev";
require("dotenv").config({ path: path.join(__dirname, "..", "..", `.env.${NODE_ENV}`), override: true });

const moduleAlias = require("module-alias");
const aliases = require("../../aliasConfig/pathAliases.config");
for (const [alias, target] of Object.entries(aliases)) {
  moduleAlias.addAlias(alias, path.join(__dirname, "..", "..", target));
}

const mongoose = require("mongoose");

const APPLY = process.argv.includes("--apply");

(async () => {
  await mongoose.connect(process.env.BASE_URL);
  const PaymentLedgerEntry = require("../commonModules/paymentsIntegrations/ledger/PaymentLedgerEntry.model");
  const now = new Date();

  const offApp = {
    paymentChannel: "offapp",
    payoutStatus: "EXCLUDED",
    exclusionReason: "OFF_APP_PAYMENT",
    excludedBy: null,
    statementId: null,
  };
  const heldTickets = {
    module: "TICKETING",
    transactionType: { $not: /_refund$/ },
    payoutStatus: "HELD",
    statementId: null,
    payoutEligibleAt: { $ne: null, $lte: now },
    refundInFlightId: null,
    refundUnknown: { $ne: true },
  };

  const [offAppRows, heldTicketRows] = await Promise.all([
    PaymentLedgerEntry.countDocuments(offApp),
    PaymentLedgerEntry.countDocuments(heldTickets),
  ]);
  console.log(`[qa5-settlement] ${APPLY ? "APPLYING" : "DRY RUN"} on ${NODE_ENV}:`, {
    offAppToPending: offAppRows,
    heldTicketsToPending: heldTicketRows,
  });

  if (APPLY) {
    const r1 = await PaymentLedgerEntry.updateMany(offApp, {
      $set: { payoutStatus: "PENDING", exclusionReason: null, excludedAt: null, excludedBy: null },
    });
    const r2 = await PaymentLedgerEntry.updateMany(heldTickets, { $set: { payoutStatus: "PENDING" } });
    console.log("[qa5-settlement] updated:", { offApp: r1.modifiedCount, heldTickets: r2.modifiedCount });
  }
  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});
