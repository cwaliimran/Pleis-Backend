/**
 * Refund amounts by cause (Payout v16 §2.4, §2.5; Monri v1.9 §6.1, §6.10;
 * Logging Schema v17 reverse rows). Pure: the preview, the "are you sure"
 * dialog and the executed refund all use this one calculation (§6.11).
 *
 *   C             part of the original CAPTURED amount refunded (ticket: ticket price)
 *   commission_C  commission on C (never on the tip); reservation: the whole commission
 *                 of the prepayment row (0 on a prepayment written before 16.12.2026)
 *   P1            processing fee of the payment on C (0 on ticketing)
 *   P2            processing fee of the refund = processing rate × C
 *
 *   cause      guest gets      reverse organizer_net         who pays the fees
 *   guest      C − P1 − P2     −(C − commission_C − P1)      guest (cancel fee P1 + P2)
 *   organizer  C               −(C − commission_C + P2)      organizer (P1 + P2)
 *   pleis      C               −(C − commission_C − P1)      Pleis
 *
 * Always: service fee 0, commission −commission_C, processing −P1 (guest,
 * pleis) or 0 (organizer), gateway = gateway rate × what the guest gets,
 * pleis_net = gross − organizer_net − gateway. Each component is rounded
 * half-up on its own (feeModel.pct).
 *
 * Several partial refunds of one original: the refund that completes it takes
 * the rest of the original's commission and processing fee, so the pair nets
 * to the cent.
 */
const fee = require("../ledger/feeModel");
const { causeOf } = require("./reasonCodes");

const REFUND_TYPE = {
  ORDERING: "ordering_refund",
  RESERVATION: "reservation_refund",
  TICKETING: "ticketing_refund",
  SUBSCRIPTION: "subscription_refund",
};

const int = (v) => Math.round(Number(v) || 0);

function refusal(code, details = {}) {
  const err = new Error(code);
  err.code = code;
  err.statusCode = 409;
  err.details = details;
  return err;
}

/**
 * What is still refundable on an original.
 *   original  the purchase ledger row (stored v17 split)
 *   prior     sums over its earlier reverse rows that are not failed:
 *             { baseCents, commissionCents, processingCents, tipCents }
 */
function refundableOf(original, prior = {}, { serviceFeeBack = false } = {}) {
  const captured = int(original.capturedCents ?? original.amountCents);
  const tip = original.module === "ORDERING" ? int(original.tipAmountCents) : 0;
  // A late capture gives everything back, the service fee included (no ticket was issued).
  const serviceFee = original.module === "TICKETING" && !serviceFeeBack ? int(original.serviceFeeCents) : 0;
  const refunded = int(prior.baseCents);
  // Ticketing: the service fee is never refunded. Ordering: the tip only with a full refund.
  const total = Math.max(0, captured - serviceFee - refunded);
  const tipLeft = Math.max(0, tip - int(prior.tipCents));
  return {
    capturedCents: captured,
    refundedCents: refunded,
    totalCents: total,
    withoutTipCents: Math.max(0, total - tipLeft),
    tipLeftCents: tipLeft,
    serviceFeeCents: serviceFee,
  };
}

/**
 * computeRefund
 *   original        purchase ledger row
 *   prior           see refundableOf
 *   mode            full | amount | items (items: amountCents = the items' value)
 *   amountCents     C for amount / items mode
 *   reasonCode      sets the cause (subscription: none)
 *   processingRate  rate of P2 (the original's snapshot, or today's when it has none, e.g. ticketing)
 */
function computeRefund({ original, prior = {}, mode = "full", amountCents, reasonCode, processingRate }) {
  const module = original.module;
  const serviceFeeBack = module === "TICKETING" && reasonCode === "late_capture";
  const refundable = refundableOf(original, prior, { serviceFeeBack });
  const rates = original.rates || {};
  const wholeOnly = module === "RESERVATION" || module === "SUBSCRIPTION";

  if (refundable.totalCents <= 0 && !(module === "ORDERING" && int(original.voucherAppliedCents) > 0 && !prior.voucherReleased)) {
    throw refusal("nothing_left_to_refund", { refundedCents: refundable.refundedCents });
  }
  if (wholeOnly && mode !== "full") throw refusal("whole_amount_only");
  if (wholeOnly && refundable.refundedCents > 0) throw refusal("already_refunded");

  let C;
  let tipPart = 0;
  if (mode === "full") {
    C = refundable.totalCents;
    tipPart = refundable.tipLeftCents;
  } else {
    C = int(amountCents);
    if (!(C > 0)) throw refusal("invalid_refund_amount");
    // A partial refund never includes the tip (Monri v1.9 §6.3).
    if (C > refundable.withoutTipCents) {
      throw refusal("refund_exceeds_refundable", { maxCents: refundable.withoutTipCents });
    }
    // Refunding everything that is left (with the tip) is a full refund.
    if (C === refundable.totalCents) tipPart = refundable.tipLeftCents;
  }
  const closes = C === refundable.totalCents;

  const cause = module === "SUBSCRIPTION" ? null : causeOf(reasonCode);
  // The service fee part is Pleis revenue: it comes back from Pleis, never from the organizer.
  const svcBack = serviceFeeBack && closes ? Math.max(0, int(original.serviceFeeCents) - int(prior.serviceFeeCents)) : 0;
  const commissionBase = C - tipPart - svcBack;
  const remainingCommission = Math.max(0, int(original.commissionCents) - int(prior.commissionCents));
  const remainingProcessing = Math.max(0, int(original.processingFeeCents) - int(prior.processingCents));

  let commissionC = 0;
  let P1 = 0;
  if (module === "ORDERING" || module === "TICKETING") {
    commissionC = closes ? remainingCommission : Math.min(remainingCommission, fee.pct(commissionBase, rates.commission));
  } else if (module === "RESERVATION") {
    // Whole only: the commission on the prepayment row comes back in full (16.12.2026).
    // A prepayment written before that carries none (its own row is netted out instead).
    commissionC = remainingCommission;
  }
  if (module === "ORDERING" || module === "RESERVATION") {
    P1 = closes ? remainingProcessing : Math.min(remainingProcessing, fee.pct(C, rates.processing));
  }
  const p2Rate = processingRate != null ? processingRate : rates.processing;
  const P2 = cause ? fee.pct(C, p2Rate) : 0;

  let guestGets;
  let organizerNet;
  let processingFee;
  const orgBase = C - svcBack;
  if (cause === "guest") {
    guestGets = C - P1 - P2;
    organizerNet = -(orgBase - commissionC - P1);
    processingFee = -P1;
  } else if (cause === "organizer") {
    guestGets = C;
    organizerNet = -(orgBase - commissionC + P2);
    processingFee = 0;
  } else if (cause === "pleis") {
    guestGets = C;
    organizerNet = -(orgBase - commissionC - P1);
    processingFee = -P1;
  } else {
    // Subscription: Pleis B2B revenue, nothing on an organizer.
    guestGets = C;
    organizerNet = 0;
    processingFee = 0;
  }
  if (guestGets < 0) throw refusal("refund_below_fees", { C, P1, P2 });

  const gross = -guestGets;
  const gateway = fee.pct(guestGets, rates.gateway);
  const pleisNet = gross - organizerNet - gateway;

  // Voucher part of an ordering purchase goes back to its reservation voucher on a full refund.
  const voucherReleased =
    module === "ORDERING" && closes && !prior.voucherReleased ? int(original.voucherAppliedCents) : 0;

  const row = fee.assertInvariant(
    {
      transactionType: REFUND_TYPE[module],
      grossCents: gross,
      tipAmountCents: -tipPart,
      voucherAppliedCents: 0,
      serviceFeeCents: -svcBack,
      capturedCents: gross,
      commissionCents: -commissionC,
      processingFeeCents: processingFee,
      gatewayCostCents: gateway,
      organizerNetCents: organizerNet,
      pleisNetCents: pleisNet,
    },
    gross,
  );

  return {
    module,
    reasonCode: reasonCode || null,
    cause,
    mode: closes && mode !== "full" ? "full" : mode,
    closes,
    C,
    tipCents: tipPart,
    serviceFeeBackCents: svcBack,
    commissionC,
    P1,
    P2,
    guestGetsCents: guestGets,
    cardCents: guestGets,
    voucherReleasedCents: voucherReleased,
    guestRetainedCents: cause === "guest" ? P1 + P2 : 0,
    refundProcessingFeeCents: cause === "organizer" ? P2 : 0,
    // What the organizer loses over the pair (shown in the dialog as "You pay …").
    organizerCostCents: cause === "organizer" ? P1 + P2 : 0,
    refundable,
    row,
  };
}

/** reservation_cancel_penalty: 3 × min(max(rate × prepaid, floor), cap); free: 3 × floor (fixed factor). */
const PENALTY_FACTOR = 3;
function reservationPenaltyCents({ prepaidCents, rates }) {
  return PENALTY_FACTOR * fee.reservationCommissionCents({ prepaidCents: int(prepaidCents), rates });
}

/** The penalty row: nothing captured, organizer −penalty, Pleis +penalty. */
function reservationPenaltyRow({ prepaidCents, rates }) {
  const penalty = reservationPenaltyCents({ prepaidCents, rates });
  return fee.assertInvariant(
    {
      transactionType: "reservation_cancel_penalty",
      grossCents: 0,
      tipAmountCents: 0,
      voucherAppliedCents: 0,
      serviceFeeCents: 0,
      capturedCents: 0,
      commissionCents: penalty,
      processingFeeCents: 0,
      gatewayCostCents: 0,
      organizerNetCents: -penalty,
      pleisNetCents: penalty,
    },
    0,
  );
}

module.exports = {
  REFUND_TYPE,
  PENALTY_FACTOR,
  refundableOf,
  computeRefund,
  reservationPenaltyCents,
  reservationPenaltyRow,
};
