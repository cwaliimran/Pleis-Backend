/**
 * Customer document enqueue timing (Billko §1.3 + product rules).
 *
 * - Ticketing: Billko fiscal invoices only (fee + tickets), NO payment confirmation, at
 *   payment, once per paid order (jobId ticketing_invoices-{orderId}); free /
 *   zero-amount skipped (Billko v3.5 §1.3, §1.4; Requirement Set P3). The first
 *   staff check-in queues the same job again as a fallback for orders paid
 *   before this rule; issuing is idempotent, so nothing is issued twice.
 *   Live Billko create only when BILLKO_FISCALIZE_ENABLED=true; with the flag off
 *   a ticket purchase has no document.
 * - Ordering: payment confirmation only, at payment (paid + amount > 0). No Billko.
 *   Reservation voucher spend counts as payment (not a discount / not a free order).
 * - Reservation: payment confirmation only, at payment (paid + amount > 0). No Billko.
 *   Min-spend voucher is issued at payment; venue ordering does not re-issue reservation PC.
 */
const { TicketingOrders } = require("../bookings/ticketings/TicketingOrders");
const { fireAndForget } = require("../../helperUtils/responseUtil");
const { enqueueFiscalDocument } = require("../../bullmq/queues");

function orderAmount(order) {
  const due = Number(
    order?.priceBreakdown?.finalTotal ?? order?.totalPrice ?? 0,
  );
  // Reservation voucher is a payment method (prepaid), not a discount.
  const voucherPaid = Number(order?.priceBreakdown?.voucherDiscount || 0);
  const base = Number.isFinite(due) ? due : 0;
  const voucher = Number.isFinite(voucherPaid) ? voucherPaid : 0;
  return base + voucher;
}

function reservationAmount(reservation) {
  const n = Number(reservation?.amount || 0);
  return Number.isFinite(n) ? n : 0;
}

function isMinSpendReservation(reservation) {
  const conditionType =
    reservation?.reservationSnapshot?.conditionType ||
    reservation?.reservationId?.conditionType ||
    reservation?.reservationType?.conditionType ||
    "";
  return (
    conditionType === "minimumSpendOnLocation" ||
    conditionType === "minimumSpend"
  );
}

/** Payment confirmation + ticket invoices — call when a ticket order becomes paid. */
function maybeEnqueueTicketingDocuments(order) {
  if (!order?._id) return;
  if (order.paymentDetails?.paymentStatus !== "paid") return;
  if (!(Number(order.orderPricing?.total || 0) > 0)) return;

  fireAndForget(
    enqueueFiscalDocument({
      kind: "ticketing_invoices",
      orderId: order._id,
    }),
    "FISCAL_TICKETING_DOCUMENTS",
  );
}

/**
 * Fallback for orders paid before documents were issued at payment.
 * Idempotent via BullMQ jobId. Safe to call on every check-in for the same order.
 */
async function enqueueTicketingInvoicesOnScan(orderId) {
  if (!orderId) return null;
  const order = await TicketingOrders.findById(orderId)
    .select("paymentDetails orderPricing")
    .lean();
  if (!order) return null;
  if (order.paymentDetails?.paymentStatus !== "paid") return null;
  const total = Number(order.orderPricing?.total || 0);
  if (!(total > 0)) return null;

  return enqueueFiscalDocument({
    kind: "ticketing_invoices",
    orderId,
  });
}

/** Payment confirmation only — call when menu order becomes paid. */
function maybeEnqueueOrderingConfirmation(order) {
  if (!order?._id) return;
  if (order.paymentStatus !== "paid") return;
  if (!(orderAmount(order) > 0)) return;

  fireAndForget(
    enqueueFiscalDocument({
      kind: "ordering_confirmation",
      orderId: order._id,
    }),
    "FISCAL_ORDERING_CONFIRMATION",
  );
}

/** Payment confirmation only — call when reservation becomes paid (amount > 0). */
function maybeEnqueueReservationConfirmation(reservation) {
  if (!reservation?._id) return;
  if (reservation.paymentDetails?.paymentStatus !== "paid") return;
  if (!(reservationAmount(reservation) > 0)) return;

  fireAndForget(
    enqueueFiscalDocument({
      kind: "reservation_confirmation",
      orderId: reservation._id,
    }),
    "FISCAL_RESERVATION_CONFIRMATION",
  );
}

module.exports = {
  isMinSpendReservation,
  maybeEnqueueTicketingDocuments,
  enqueueTicketingInvoicesOnScan,
  maybeEnqueueOrderingConfirmation,
  maybeEnqueueReservationConfirmation,
};
