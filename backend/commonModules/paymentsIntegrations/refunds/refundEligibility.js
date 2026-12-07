/**
 * Who may refund what, and when (Monri v1.9 §6.2, §6.3, §6.8, §6.9, §7;
 * plan 02-refunds §1). Throws an error with a stable code and HTTP status;
 * the dialog shows the code's message.
 */
const { REASONS, reasonOf, isDialogReason } = require("./reasonCodes");

const flag = (name) => process.env[name] === "true";

function refuse(code, statusCode = 409, details = {}) {
  const err = new Error(code);
  err.code = code;
  err.statusCode = statusCode;
  err.details = details;
  throw err;
}

/**
 * actor   { role: superadmin | organizer | manager | staff | guest | system, organizations?: ObjectId[] }
 * source  dialog for a person in the refund dialog; otherwise the automatic flow
 */
function assertEligible({ original, actor, reasonCode, mode, source = "dialog", note, priorApprovedMonri = 0, cardCents = 0, reservation }) {
  if (!original) refuse("original_not_found", 404);
  if (/_refund$/.test(original.transactionType || "")) refuse("not_a_purchase");
  if (original.paymentChannel === "offapp") refuse("paid_outside_pleis");
  const reason = reasonOf(reasonCode);
  const role = actor?.role || "system";
  const isSuperAdmin = role === "superadmin";
  const module = original.module;

  // Actors (§6.2): staff never start a refund by hand; their reject / cancel runs the automatic flow.
  if (source === "dialog") {
    if (!["superadmin", "organizer", "manager"].includes(role)) refuse("refund_not_allowed_for_role", 403);
    if (!isDialogReason(reasonCode, module)) refuse("reason_not_selectable", 400);
  }
  if (reason.superadminOnly && source === "dialog" && !isSuperAdmin) refuse("reason_superadmin_only", 403);
  if (["organizer", "manager"].includes(role)) {
    const own = (actor.organizations || []).map(String);
    if (!own.includes(String(original.organization))) refuse("not_your_organization", 403);
  }
  if (reasonCode === "other" && !String(note || "").trim()) refuse("note_required", 400);
  if (reasonCode === "chargeback" && !isSuperAdmin) refuse("chargeback_superadmin_only", 403);

  // Module rules (§6.2, §6.4, §6.10, §7).
  if (module === "SUBSCRIPTION" && !isSuperAdmin && role !== "system") refuse("subscription_refund_superadmin_only", 403);
  if (module === "TICKETING") {
    // late_capture: no ticket was ever issued, so no storno is needed and no flag applies.
    if (!["event_cancelled", "duplicate_or_mismatch", "late_capture", "chargeback"].includes(reasonCode)) refuse("ticket_refund_reason");
    if (reasonCode === "event_cancelled" && !flag("EVENT_CANCEL_REFUNDS_ENABLED")) refuse("event_cancel_refunds_disabled");
    if (reasonCode === "duplicate_or_mismatch" && !flag("TICKET_REFUNDS_ENABLED")) refuse("ticket_refunds_disabled");
  }
  if (module === "RESERVATION") {
    if (mode !== "full") refuse("whole_amount_only");
    if (reasonCode === "reservation_cancelled_in_window" && !flag("GUEST_RESERVATION_CANCEL_REFUND_ENABLED")) {
      refuse("guest_cancel_refunds_disabled");
    }
    const used = Number(reservation?.voucher?.usedAmount || 0);
    // A chargeback already happened at the bank: it is recorded whatever the voucher shows.
    if (used > 0 && reasonCode !== "chargeback") refuse("voucher_already_used", 409, { usedAmount: used });
  }
  if (module !== "ORDERING" && module !== "TICKETING" && mode !== "full") refuse("whole_amount_only");

  // Payout state (§6.2, §6.8): settled is fine; inside an open statement is not.
  if (original.statementId && original.payoutStatus !== "PAID") {
    refuse("refund_blocked_by_statement", 409, { statementId: original.statementId });
  }
  // One at a time; an unknown answer blocks until resolved (§6.9).
  if (original.refundUnknown) refuse("refund_unknown_pending");
  if (original.refundInFlightId) refuse("refund_in_progress");

  // Monri test merchant: one refund per payment (plan 02-refunds §0).
  if (cardCents > 0 && priorApprovedMonri > 0 && !flag("MONRI_MULTIPLE_REFUNDS_PER_PAYMENT")) {
    refuse("one_monri_refund_per_payment");
  }
  return { reason, cause: REASONS[reasonCode].cause };
}

module.exports = { assertEligible, refuse };
