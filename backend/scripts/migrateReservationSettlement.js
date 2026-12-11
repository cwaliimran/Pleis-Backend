#!/usr/bin/env node
/**
 * Q&A-4 #3 and #7 (Payout v16 §2.2) — existing reservation ledger rows.
 *
 *   1. Prepayments written EXCLUDED / RESERVATION_ACT_NOT_COMMISSIONED (the pre-v17
 *      rule) become HELD while their free cancellation window is open, PENDING after.
 *      Rows already in a statement or excluded for another reason are left alone.
 *   2. With --commission-since=YYYY-MM-DD: reservations checked in or marked no-show
 *      since that day get their reservation_commission row (idempotent).
 *
 * Usage:  NODE_ENV=dev node backend/scripts/migrateReservationSettlement.js [--commission-since=2026-12-01] [--apply]
 * Without --apply it only reports what it would change (dry run).
 */
const path = require("path");
const NODE_ENV = process.env.NODE_ENV || "dev";
require("dotenv").config({ path: path.join(__dirname, "..", "..", `.env.${NODE_ENV}`), override: true });
require("module-alias/register");
const mongoose = require("mongoose");

const APPLY = process.argv.includes("--apply");
const sinceArg = (process.argv.find((a) => a.startsWith("--commission-since=")) || "").split("=")[1];
const SINCE = sinceArg ? new Date(`${sinceArg}T00:00:00Z`) : null;

(async () => {
  await mongoose.connect(process.env.BASE_URL);
  const PaymentLedgerEntry = require("../commonModules/paymentsIntegrations/ledger/PaymentLedgerEntry.model");
  const now = new Date();

  const legacy = {
    module: "RESERVATION",
    payoutStatus: "EXCLUDED",
    exclusionReason: "RESERVATION_ACT_NOT_COMMISSIONED",
    statementId: null,
  };
  const toHeld = await PaymentLedgerEntry.countDocuments({ ...legacy, payoutEligibleAt: { $gt: now } });
  const toPending = await PaymentLedgerEntry.countDocuments({
    ...legacy,
    $or: [{ payoutEligibleAt: { $lte: now } }, { payoutEligibleAt: null }],
  });

  let realized = [];
  if (SINCE) {
    const { UserReservations } = require("@UserReservationsModel");
    realized = await UserReservations.find({
      status: { $in: ["checkedIn", "noShow"] },
      $or: [{ "checkInRecord.at": { $gte: SINCE } }, { "noShowRecord.at": { $gte: SINCE } }],
    }).lean();
    const keys = realized.map((r) => `res_commission:${r._id}`);
    const existing = new Set(
      (await PaymentLedgerEntry.find({ entryKey: { $in: keys } }).select("entryKey").lean()).map((e) => e.entryKey),
    );
    realized = realized.filter((r) => !existing.has(`res_commission:${r._id}`));
  }

  console.log(`[reservation-settlement] ${APPLY ? "APPLYING" : "DRY RUN"} on ${NODE_ENV}:`, {
    prepaymentsToHeld: toHeld,
    prepaymentsToPending: toPending,
    commissionRowsToWrite: SINCE ? realized.length : "skipped (no --commission-since)",
  });

  if (APPLY) {
    const unset = { exclusionReason: null, excludedAt: null, excludedBy: null };
    const r1 = await PaymentLedgerEntry.updateMany(
      { ...legacy, payoutEligibleAt: { $gt: now } },
      { $set: { payoutStatus: "HELD", ...unset } },
    );
    const r2 = await PaymentLedgerEntry.updateMany(
      { ...legacy, $or: [{ payoutEligibleAt: { $lte: now } }, { payoutEligibleAt: null }] },
      { $set: { payoutStatus: "PENDING", ...unset } },
    );
    let written = 0;
    if (realized.length) {
      const { recordReservationCommission } = require("../commonModules/paymentsIntegrations/ledger/reservationCommissionRow");
      for (const r of realized) {
        const at = r.status === "noShow" ? r.noShowRecord?.at : r.checkInRecord?.at;
        const row = await recordReservationCommission({ reservation: r, at: at ? new Date(at) : now });
        if (row) written += 1;
      }
    }
    console.log("[reservation-settlement] updated:", { held: r1.modifiedCount, pending: r2.modifiedCount, commissionRows: written });
  }
  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});
