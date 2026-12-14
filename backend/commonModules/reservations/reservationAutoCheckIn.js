/**
 * Reservation jobs of Payout v16 §2.2 (run every 15 minutes by the worker):
 *
 * 1. Automatic check-in: a reservation still Confirmed 48 hours after the end
 *    of its slot becomes Checked in (Show) with checkInRecord.via = "auto"
 *    (checkin_source auto). It writes the reservation commission row like a
 *    manual check-in, awards nothing and notifies nobody. No-show is still set
 *    only by staff.
 * 2. A minimum spend prepayment is HELD until its free cancellation window
 *    closes; then it becomes PENDING (eligible for the statement).
 */
const { UserReservations } = require("@UserReservationsModel");
const PaymentLedgerEntry = require("../paymentsIntegrations/ledger/PaymentLedgerEntry.model");
const { changeReservationStatus } = require("./reservationStatusService");

const AUTO_CHECKIN_AFTER_MS = 48 * 60 * 60 * 1000;
const BATCH = 200;

/** End of the last slot of a reservation (falls back to the last slot start / date). */
function reservationEndTime(reservation) {
  let end = null;
  for (const day of reservation?.timingSlots?.dateTimeSlots || []) {
    const slots = Array.isArray(day?.timeSlots) ? day.timeSlots : [];
    const candidates = slots.length ? slots.map((t) => t.endTime || t.startTime) : [day?.date];
    for (const c of candidates) {
      const d = c ? new Date(c) : null;
      if (d && !Number.isNaN(d.getTime()) && (!end || d > end)) end = d;
    }
  }
  return end;
}

/** @param {{ now?: Date, filter?: object }} [opts] filter narrows the scan (tests). */
async function autoCheckInReservations({ now = new Date(), filter = {} } = {}) {
  const cutoff = new Date(now.getTime() - AUTO_CHECKIN_AFTER_MS);
  const candidates = await UserReservations.find({
    ...filter,
    status: "confirmed",
    $or: [
      { "timingSlots.dateTimeSlots.timeSlots.endTime": { $lt: cutoff } },
      { "timingSlots.dateTimeSlots.timeSlots.startTime": { $lt: cutoff } },
      { "timingSlots.dateTimeSlots.date": { $lt: cutoff } },
    ],
  })
    .select("_id timingSlots")
    .limit(BATCH)
    .lean();

  const summary = { checked: candidates.length, checkedIn: 0, skipped: 0, failed: 0 };
  for (const r of candidates) {
    const end = reservationEndTime(r);
    if (!end || end >= cutoff) {
      summary.skipped += 1;
      continue;
    }
    try {
      const result = await changeReservationStatus({
        id: r._id,
        status: "checkedIn",
        actorId: null,
        via: "auto",
        reason: "Checked in automatically 48 h after the reservation ended",
      });
      if (result.ok) summary.checkedIn += 1;
      else summary.skipped += 1;
    } catch (err) {
      summary.failed += 1;
      console.error(`[reservation-auto-checkin] ${r._id}:`, err.message);
    }
  }
  return summary;
}

async function releaseHeldReservationPrepayments({ now = new Date() } = {}) {
  const res = await PaymentLedgerEntry.updateMany(
    {
      module: "RESERVATION",
      transactionType: "reservation_purchase",
      payoutStatus: "HELD",
      statementId: null,
      payoutEligibleAt: { $lte: now },
    },
    { $set: { payoutStatus: "PENDING" } },
  );
  return { released: res.modifiedCount || 0 };
}

/**
 * Q&A-5 #12: a ticket purchase is HELD until its event ends, then eligible
 * (PENDING). Before this the statement run was the only thing that moved it,
 * so it read HELD long after the event. A row with a refund in flight or an
 * unknown refund answer stays HELD until that is resolved.
 */
async function releaseHeldTicketPurchases({ now = new Date() } = {}) {
  const res = await PaymentLedgerEntry.updateMany(
    {
      module: "TICKETING",
      transactionType: { $not: /_refund$/ },
      payoutStatus: "HELD",
      statementId: null,
      payoutEligibleAt: { $ne: null, $lte: now },
      refundInFlightId: null,
      refundUnknown: { $ne: true },
    },
    { $set: { payoutStatus: "PENDING" } },
  );
  return { ticketsReleased: res.modifiedCount || 0 };
}

async function runReservationSettlementJobs({ now = new Date() } = {}) {
  const checkIn = await autoCheckInReservations({ now });
  const held = await releaseHeldReservationPrepayments({ now });
  const tickets = await releaseHeldTicketPurchases({ now });
  return { ...checkIn, ...held, ...tickets };
}

module.exports = {
  AUTO_CHECKIN_AFTER_MS,
  reservationEndTime,
  autoCheckInReservations,
  releaseHeldReservationPrepayments,
  releaseHeldTicketPurchases,
  runReservationSettlementJobs,
};
