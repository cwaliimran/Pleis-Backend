/**
 * Organizer side cancels a confirmed reservation (Monri v1.9 §7; Requirement
 * Set v13.13 §P; plan 02-refunds §2.4). Used by the admin / organizer panel
 * and the staff app through changeReservationStatus.
 *
 *   paid (minimum spend)  the whole prepayment back (reservation_cancelled_by_organizer,
 *                         cause organizer) + penalty 3 × min(max(rate × prepaid, floor), cap)
 *   free                  penalty 3 × floor only
 *
 * The penalty of a paid one is written by the refund's side effect, so it
 * lands once whether the refund started here or from the transaction list.
 */
const { loadOriginal, previewRefund, startRefund, recordReservationCancelPenalty } = require("./refundEngine");
const { reservationPenaltyCents } = require("./refundAmounts");
const { resolveRates } = require("../ledger/rateResolver");

const REASON = "reservation_cancelled_by_organizer";
const enabled = () => process.env.REFUNDS_V19_ENABLED === "true";

const isOrganizerCancel = (from, to) => from === "confirmed" && to === "cancelled";

async function prepaidEntryOf(reservation) {
  if (!(Number(reservation.amount || 0) > 0)) return null;
  const entry = await loadOriginal({ module: "RESERVATION", orderId: reservation._id });
  return entry && ["completed", "refunded"].includes(entry.status) ? entry : null;
}

function actorFor({ actorId, via, reservation, name = "" }) {
  return {
    userId: actorId || null,
    role: via === "staff" ? "staff" : "organizer",
    name,
    via: via === "staff" ? "mobile_staff_app" : "web_admin_app",
    organizations: [String(reservation.organizationId)],
  };
}

/**
 * What cancelling this reservation means in money, for the confirm dialogs.
 * { applies, paid, guestGetsCents, organizerCostCents, processingFeesCents, penaltyCents, refused }
 */
async function reservationCancelPreview({ reservation, actorId = null, via = "admin" }) {
  if (!enabled() || reservation.status !== "confirmed") return { applies: false };
  const prepaid = await prepaidEntryOf(reservation);
  if (!prepaid) {
    const rates = await resolveRates({ module: "RESERVATION", companyId: reservation.companyOrganizer || null });
    const penaltyCents = reservationPenaltyCents({ prepaidCents: 0, rates });
    return { applies: true, paid: false, guestGetsCents: 0, processingFeesCents: 0, penaltyCents, organizerCostCents: penaltyCents, refused: null };
  }
  const preview = await previewRefund({
    originalEntryId: prepaid._id,
    mode: "full",
    reasonCode: REASON,
    actor: actorFor({ actorId, via, reservation }),
    source: "reservation_cancel",
  });
  const a = preview.amounts;
  return {
    applies: true,
    paid: true,
    originalEntryId: String(prepaid._id),
    guestGetsCents: a.guestGetsCents,
    processingFeesCents: a.p1Cents + a.p2Cents,
    penaltyCents: a.penaltyCents,
    organizerCostCents: a.organizerCostCents,
    paymentMethod: preview.original.paymentMethod,
    cardBrand: preview.original.cardBrand,
    cardLast4: preview.original.cardLast4,
    refused: preview.refused,
  };
}

/** Before the status changes: a paid reservation whose refund would be refused is not cancelled. */
async function assertCancelRefundable({ reservation, actorId, via }) {
  if (!enabled() || reservation.status !== "confirmed") return null;
  try {
    const p = await reservationCancelPreview({ reservation, actorId, via });
    return p.refused ? p.refused : null;
  } catch (err) {
    // An already refunded / busy prepayment does not block the cancellation itself.
    if (["nothing_left_to_refund", "already_refunded"].includes(err.code)) return null;
    return { code: err.code || err.message, details: err.details || {} };
  }
}

/** After the status is cancelled: start the refund (paid) or write the penalty (free). */
async function afterOrganizerCancel({ reservation, actorId, via, actorName = "" }) {
  if (!enabled()) return null;
  const actor = actorFor({ actorId, via, reservation, name: actorName });
  const prepaid = await prepaidEntryOf(reservation);
  if (!prepaid) {
    const penalty = await recordReservationCancelPenalty({ reservation, prepaidEntry: null, actor });
    return { refund: null, penaltyEntryId: penalty?._id || null };
  }
  try {
    const attempt = await startRefund({
      originalEntryId: prepaid._id,
      mode: "full",
      reasonCode: REASON,
      actor,
      source: "reservation_cancel",
      idempotencyKey: `auto:RESERVATION:${reservation._id}:${REASON}`,
    });
    return { refund: { attemptId: attempt._id, status: attempt.status, number: attempt.refundNumber || null } };
  } catch (err) {
    console.error("[reservation-cancel-refund]", reservation._id, err.code || err.message);
    return { refund: { status: "not_started", code: err.code || err.message } };
  }
}

/* ------------------------------------------------------------ guest cancel */

const GUEST_REASON = "reservation_cancelled_in_window";
const guestEnabled = () => enabled() && process.env.GUEST_RESERVATION_CANCEL_REFUND_ENABLED === "true";

const guestActor = (userId) => ({ userId: userId || null, role: "guest", name: "", via: "guest_app" });

/**
 * Guest cancels a paid (minimum spend) reservation inside the free window
 * (Monri v1.9 §7): the prepayment back less the cancel fee (P1 + P2, cause guest).
 * { paid, refundEnabled, guestGetsCents, cancelFeeCents, prepaidCents, refused }
 */
async function guestCancelPreview({ reservation, userId }) {
  const prepaid = await prepaidEntryOf(reservation);
  if (!prepaid) return { paid: false, refundEnabled: guestEnabled() };
  if (!guestEnabled()) return { paid: true, refundEnabled: false, prepaidCents: prepaid.capturedCents ?? prepaid.amountCents };
  try {
    const preview = await previewRefund({
      originalEntryId: prepaid._id,
      mode: "full",
      reasonCode: GUEST_REASON,
      actor: guestActor(userId),
      source: "guest_cancel",
    });
    const a = preview.amounts;
    return {
      paid: true,
      refundEnabled: true,
      prepaidCents: preview.original.capturedCents,
      guestGetsCents: a.guestGetsCents,
      cancelFeeCents: a.guestRetainedCents,
      paymentMethod: preview.original.paymentMethod,
      cardBrand: preview.original.cardBrand,
      cardLast4: preview.original.cardLast4,
      refused: preview.refused,
    };
  } catch (err) {
    return { paid: true, refundEnabled: true, refused: { code: err.code || err.message, details: err.details || {} } };
  }
}

/** After the guest's cancellation is saved: start the refund. The cancellation stands if it fails. */
async function afterGuestCancel({ reservation, userId }) {
  if (!guestEnabled()) return null;
  const prepaid = await prepaidEntryOf(reservation);
  if (!prepaid) return null;
  try {
    const attempt = await startRefund({
      originalEntryId: prepaid._id,
      mode: "full",
      reasonCode: GUEST_REASON,
      actor: guestActor(userId),
      source: "guest_cancel",
      idempotencyKey: `auto:RESERVATION:${reservation._id}:${GUEST_REASON}`,
    });
    return { attemptId: attempt._id, status: attempt.status, number: attempt.refundNumber || null };
  } catch (err) {
    console.error("[guest-cancel-refund]", reservation._id, err.code || err.message);
    return { status: "not_started", code: err.code || err.message };
  }
}

module.exports = {
  isOrganizerCancel,
  reservationCancelPreview,
  assertCancelRefundable,
  afterOrganizerCancel,
  guestCancelPreview,
  afterGuestCancel,
};
