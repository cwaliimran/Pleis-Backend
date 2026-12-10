/**
 * What the refund dialog needs before any amount is typed (prototype v12.8
 * refundState / openRefund): can this row be refunded by this actor, and if
 * not, why; what is left; the lines to pick; the reasons offered; earlier
 * attempts. The amounts themselves come from POST /refunds/preview.
 */
const RefundAttempt = require("./RefundAttempt.model");
const { loadOriginal, priorOf } = require("./refundEngine");
const { refundableOf } = require("./refundAmounts");
const { linesOf } = require("./refundItems");
const { dialogReasons, DEFAULT_REASON } = require("./reasonCodes");

const flag = (name) => process.env[name] === "true";

/** The first reason that blocks the Refund action, or null (prototype refundState order). */
function blockedReason({ original, actor, refundable, reservation }) {
  const isSuperAdmin = actor.role === "superadmin";
  if (!flag("REFUNDS_V19_ENABLED")) return "refunds_v19_disabled";
  if (/_refund$/.test(original.transactionType || "")) return "not_a_purchase";
  if (["reservation_cancel_penalty", "reservation_commission", "balance_carry"].includes(original.transactionType)) {
    return "not_a_purchase";
  }
  if (original.paymentChannel === "offapp") return "paid_outside_pleis";
  if (original.status !== "completed" && original.status !== "refunded") return "nothing_captured";
  if (refundable.capturedCents <= 0 && !(Number(original.voucherAppliedCents) > 0)) return "nothing_captured";
  if (original.refundUnknown) return "refund_unknown_pending";
  if (original.refundInFlightId) return "refund_in_progress";
  if (refundable.totalCents <= 0 && !(original.module === "ORDERING" && Number(original.voucherAppliedCents) > 0 && original.status !== "refunded")) {
    return "already_refunded";
  }
  if (original.module === "SUBSCRIPTION" && !isSuperAdmin) return "subscription_refund_superadmin_only";
  if (original.module === "TICKETING") {
    if (!isSuperAdmin) return "ticket_refund_superadmin_only";
    if (!flag("TICKET_REFUNDS_ENABLED")) return "ticket_refunds_disabled";
  }
  if (original.module === "RESERVATION") {
    if (refundable.refundedCents > 0) return "already_refunded";
    // The voucher code has a schema default; a voucher is issued once its status is set at payment.
    if (!reservation?.voucher?.status) return "voucher_not_issued";
    if (Number(reservation.voucher.usedAmount || 0) > 0) return "voucher_already_used";
    if (!["pending", "applied"].includes(reservation.voucher.status)) return "voucher_not_active";
  }
  // Subscription payments never enter a payout (always EXCLUDED); that does not block their refund.
  if (original.payoutStatus === "EXCLUDED" && original.module !== "SUBSCRIPTION") return "excluded_from_payout";
  if (original.statementId && original.payoutStatus !== "PAID") return "refund_blocked_by_statement";
  if (["organizer", "manager"].includes(actor.role) && !(actor.organizations || []).includes(String(original.organization))) {
    return "not_your_organization";
  }
  return null;
}

async function refundContext({ originalEntryId, actor }) {
  const original = await loadOriginal({ originalEntryId });
  if (!original) return null;
  const prior = await priorOf(original);
  const refundable = refundableOf(original, prior);

  let reservation = null;
  if (original.module === "RESERVATION") {
    const { UserReservations } = require("@UserReservationsModel");
    reservation = await UserReservations.findById(original.orderId).select("status voucher amount").lean();
  }
  const lines = await linesOf(original);
  const attempts = await RefundAttempt.find({ originalEntryId: original._id })
    .sort({ createdAt: -1 })
    .select("status refundNumber reasonCode causedBy mode items amounts.baseCents amounts.guestGetsCents amounts.cardCents actor.name actor.role createdAt approvedAt declinedAt monri.lastError needsExclusion")
    .lean();
  const isSuperAdmin = actor.role === "superadmin";

  return {
    original: {
      id: String(original._id),
      module: original.module,
      orderId: String(original.orderId),
      transactionType: original.transactionType || null,
      status: original.status,
      capturedCents: refundable.capturedCents,
      refundedCents: refundable.refundedCents,
      refundableCents: refundable.totalCents,
      refundableWithoutTipCents: refundable.withoutTipCents,
      tipLeftCents: refundable.tipLeftCents,
      serviceFeeCents: refundable.serviceFeeCents,
      voucherAppliedCents: Number(original.voucherAppliedCents || 0),
      paymentMethod: original.paymentMethod || null,
      cardBrand: original.cardBrand || null,
      cardLast4: original.cardLast4 || null,
      payoutStatus: original.payoutStatus || null,
      afterPayout: original.payoutStatus === "PAID",
      statementId: original.statementId ? String(original.statementId) : null,
    },
    blocked: blockedReason({ original, actor, refundable, reservation }),
    modes: original.module === "ORDERING" ? ["full", "items", "amount"] : original.module === "TICKETING" ? ["full", "items"] : ["full"],
    reasons: dialogReasons({ isSuperAdmin, module: original.module }),
    defaultReason: DEFAULT_REASON[original.module] || "customer_request",
    lines,
    reservation: reservation
      ? {
          status: reservation.status,
          voucherCode: reservation.voucher?.code || null,
          voucherStatus: reservation.voucher?.status || null,
          voucherUsedCents: Math.round(Number(reservation.voucher?.usedAmount || 0) * 100),
        }
      : null,
    oneMonriRefundOnly: !flag("MONRI_MULTIPLE_REFUNDS_PER_PAYMENT"),
    monriRefundsSoFar: prior.approvedMonri,
    attempts,
  };
}

module.exports = { refundContext, blockedReason };
