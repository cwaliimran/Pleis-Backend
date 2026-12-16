/**
 * reservation_commission row (Payout v16 §2.2, §4.2; Logging Schema v17).
 *
 * From 16.12.2026 (client) a prepayment carries its commission on its own row,
 * charged when it is written (feeModel.reservationPurchase, commissionOnPurchase),
 * and a refund gives it back on its reverse row, as in ordering: no row here.
 * This row is still written for a free reservation (nothing prepaid) and for a
 * prepayment written before that, which carries no commission. For those the
 * commission arises when the reservation is realized, as its own row with
 * nothing captured:
 *
 *   commission     = min( max( reservations rate × prepaid , floor ) , cap )
 *                    (a free reservation: prepaid 0, so exactly the floor)
 *   organizer_net  = −commission   (deducted from the organizer's position)
 *   pleis_net      = +commission
 *
 * Written once per reservation (entryKey res_commission:<reservationId>) at a
 * check-in (staff, admin, guest, scan), an automatic check-in 48 h after the
 * slot ends, or a no-show. PENDING and eligible at once. Linked to the
 * prepayment row; none on a free reservation.
 *
 * The free allowance (§4.6) is not built yet: the row is always charged.
 *
 * A refund invalidates it (client decision 15.12.2026: "if refund or cancel
 * happens, this row is invalidated, no commission goes through"): a refunded
 * prepayment gets no row at check-in, and a row already written is netted out
 * by a reverse row (res_commission_rev:<reservationId>), so the pair is €0 in
 * the statement.
 */
const mongoose = require("mongoose");
const PaymentLedgerEntry = require("./PaymentLedgerEntry.model");
const feeModel = require("./feeModel");
const { resolveRates } = require("./rateResolver");
const { purchaseEntryKey } = require("./ledgerV17");

const REALIZED = new Set(["checkedIn", "noShow"]);

const entryKeyOf = (reservationId) => `res_commission:${String(reservationId)}`;

async function findPrepayment(reservationId) {
  const id = new mongoose.Types.ObjectId(String(reservationId));
  return PaymentLedgerEntry.findOne({
    $or: [
      { entryKey: purchaseEntryKey("RESERVATION", id) },
      { orderId: id, module: "RESERVATION", transactionType: "reservation_purchase" },
    ],
  }).lean();
}

/**
 * @param {object} args
 * @param {object} args.reservation  UserReservations doc (after the status change)
 * @param {"checkin"|"auto_checkin"|"no_show"} [args.source]
 * @param {Date}   [args.at]
 * @returns {Promise<object|null>} the row, or null when nothing is charged
 */
async function recordReservationCommission({ reservation, source, at = new Date() }) {
  if (!reservation?._id || !REALIZED.has(String(reservation.status))) return null;

  const prepayment = await findPrepayment(reservation._id);
  // The commission is already on the prepayment row (16.12.2026): nothing to write.
  if (prepayment?.commissionOnPurchase) return null;
  // A refunded prepayment leaves nothing to commission on top of it.
  const prepaidCents = prepayment
    ? Math.max(0, Math.round(Number(prepayment.capturedCents ?? prepayment.amountCents) || 0) - Math.round(Number(prepayment.refundedBaseCents) || 0))
    : 0;

  // Refunded in full before check-in: no commission goes through.
  if (prepayment && prepaidCents <= 0) return null;

  const companyId = reservation.companyOrganizer || prepayment?.companyOrganizer || null;
  const rates = await resolveRates({ module: "RESERVATION", at, companyId });
  const row = feeModel.reservationCommission({ prepaidCents, rates });
  // No reservation commission configured (rate 0 and floor 0): nothing to write.
  if (!(row.commissionCents > 0)) return null;

  const kind = source || (reservation.status === "noShow" ? "no_show" : "checkin");
  const key = entryKeyOf(reservation._id);
  return PaymentLedgerEntry.findOneAndUpdate(
    { entryKey: key },
    {
      $setOnInsert: {
        schemaVersion: 17,
        entryKey: key,
        linkedEntryId: prepayment?._id || null,
        orderId: new mongoose.Types.ObjectId(String(reservation._id)),
        orderType: "userreservations",
        module: "RESERVATION",
        organization: reservation.organizationId || prepayment?.organization || null,
        companyOrganizer: companyId,
        user: reservation.userId || null,
        provider: "pleis",
        amountCents: 0,
        paymentStatus: "not_applicable",
        capturedAt: at,
        ...row,
        tipAmountCents: 0,
        status: "completed",
        rates: { ...row.rates, pspRateId: null },
        notes: `Reservation commission · ${kind}`,
        payoutStatus: "PENDING",
        payoutEligibleAt: at,
        paymentChannel: "pleis",
        documentStatus: "NONE",
      },
    },
    { upsert: true, new: true },
  ).lean();
}

const reverseKeyOf = (reservationId) => `res_commission_rev:${String(reservationId)}`;

/**
 * The prepayment was refunded: the commission row, if one was written, is
 * netted out by a reverse row (organizer +commission, Pleis −commission).
 * Once per reservation. @returns the reverse row, or null when there is none to reverse.
 */
async function invalidateReservationCommission({ reservationId, refundNumber = null, at = new Date() }) {
  if (!reservationId) return null;
  const row = await PaymentLedgerEntry.findOne({ entryKey: entryKeyOf(reservationId) }).lean();
  if (!row || !(Number(row.commissionCents) > 0)) return null;
  const key = reverseKeyOf(reservationId);
  return PaymentLedgerEntry.findOneAndUpdate(
    { entryKey: key },
    {
      $setOnInsert: {
        schemaVersion: 17,
        entryKey: key,
        transactionType: "reservation_commission",
        linkedEntryId: row._id,
        orderId: row.orderId,
        orderType: "userreservations",
        module: "RESERVATION",
        organization: row.organization,
        companyOrganizer: row.companyOrganizer,
        user: row.user,
        provider: "pleis",
        amountCents: 0,
        paymentStatus: "not_applicable",
        capturedAt: at,
        grossCents: 0,
        tipAmountCents: 0,
        voucherAppliedCents: 0,
        serviceFeeCents: 0,
        capturedCents: 0,
        commissionCents: -row.commissionCents,
        processingFeeCents: 0,
        gatewayCostCents: 0,
        organizerNetCents: row.commissionCents,
        pleisNetCents: -row.commissionCents,
        status: "completed",
        rates: row.rates,
        notes: `Reservation commission${refundNumber ? ` ${refundNumber}` : ""} · refunded`,
        payoutStatus: "PENDING",
        payoutEligibleAt: at,
        paymentChannel: "pleis",
        documentStatus: "NONE",
      },
    },
    { upsert: true, new: true },
  ).lean();
}

module.exports = { recordReservationCommission, invalidateReservationCommission, entryKeyOf, reverseKeyOf, findPrepayment };
