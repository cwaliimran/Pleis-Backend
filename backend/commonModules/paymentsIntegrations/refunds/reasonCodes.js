/**
 * Refund reason codes (Monri v1.9 §6.4; Logging Schema v17 refund_reason_code).
 *
 * The reason sets refund_caused_by; the cause is never typed in. `dialog`
 * reasons are offered in the refund dialog, the others are written by the
 * automatic flows. Labels: the refund email's REFUND_REASON (hr) and the
 * admin dialog (en).
 */
const REASONS = {
  customer_request: { cause: "organizer", dialog: true, hr: "Zahtjev kupca", en: "Customer request" },
  service_not_delivered: { cause: "organizer", dialog: true, hr: "Usluga nije izvršena", en: "Service not delivered" },
  goodwill: { cause: "organizer", dialog: true, hr: "Odluka organizatora", en: "Goodwill" },
  order_rejected_after_capture: {
    cause: "organizer",
    dialog: true,
    hr: "Narudžba odbijena nakon plaćanja",
    en: "Order rejected after payment",
  },
  other: { cause: "organizer", dialog: true, noteRequired: true, hr: "Ostalo", en: "Other" },
  duplicate_or_mismatch: {
    cause: "pleis",
    dialog: true,
    superadminOnly: true,
    hr: "Tehnička greška: dvostruka naplata ili pogrešan iznos",
    en: "Duplicate charge or wrong amount",
  },
  reservation_cancelled_in_window: { cause: "guest", hr: "Otkazivanje kupca", en: "Guest cancelled in the free window" },
  reservation_cancelled_by_organizer: {
    cause: "organizer",
    hr: "Otkazivanje organizatora",
    en: "Organizer cancelled the reservation",
  },
  event_cancelled: { cause: "organizer", hr: "Otkazan događaj", en: "Event cancelled" },
  late_capture: { cause: "pleis", hr: "Naplata nakon otkazivanja", en: "Payment after cancellation" },
  // The card issuer took the money back (dispute); recorded by the superadmin, no Monri call.
  chargeback: { cause: "pleis", hr: "Osporena transakcija (chargeback)", en: "Chargeback" },
  // Paid at the venue (cash, venue terminal, other) and refunded there by the organizer;
  // marked in Pleis so the commission and the loyalty come back. No Monri call.
  refunded_at_venue: { cause: "organizer", hr: "Povrat na lokaciji (izvan aplikacije)", en: "Refunded at the venue (outside the app)" },
};

const REASON_CODES = Object.keys(REASONS);

function reasonOf(code) {
  const reason = REASONS[code];
  if (!reason) {
    const err = new Error("invalid_refund_reason");
    err.code = "INVALID_REFUND_REASON";
    err.statusCode = 400;
    throw err;
  }
  return reason;
}

/** The cause a reason code sets (subscription refunds have none). */
const causeOf = (code) => reasonOf(code).cause;

/**
 * Reasons the dialog offers per module (prototype v12.8 reasonsFor): a ticket
 * only for a duplicate or wrong amount; a reservation prepayment as an
 * organizer cancellation (or a duplicate); an order for every dialog reason
 * except the reservation one. Superadmin-only reasons are left out for others.
 */
const MODULE_DIALOG_REASONS = {
  TICKETING: ["duplicate_or_mismatch"],
  RESERVATION: ["reservation_cancelled_by_organizer", "duplicate_or_mismatch"],
  ORDERING: REASON_CODES.filter((code) => REASONS[code].dialog),
  // Subscription refund: superadmin only, whole amount, no cause (Monri v1.9 §6.2; plan 03 §2.6).
  SUBSCRIPTION: ["customer_request", "goodwill", "duplicate_or_mismatch", "other"],
};
const DEFAULT_REASON = {
  TICKETING: "duplicate_or_mismatch",
  RESERVATION: "reservation_cancelled_by_organizer",
  ORDERING: "customer_request",
  SUBSCRIPTION: "customer_request",
};

const isDialogReason = (code, module) =>
  module ? (MODULE_DIALOG_REASONS[module] || []).includes(code) : Boolean(REASONS[code]?.dialog);

/** Reasons the dialog offers to this actor (for one module, or the generic list). */
const dialogReasons = ({ isSuperAdmin, module } = {}) =>
  (module ? MODULE_DIALOG_REASONS[module] || [] : REASON_CODES.filter((code) => REASONS[code].dialog))
    .filter((code) => isSuperAdmin || !REASONS[code].superadminOnly)
    .map((code) => ({
      code,
      cause: REASONS[code].cause,
      noteRequired: Boolean(REASONS[code].noteRequired),
      superadminOnly: Boolean(REASONS[code].superadminOnly),
      label: REASONS[code].en,
      labelHr: REASONS[code].hr,
    }));

module.exports = { REASONS, REASON_CODES, DEFAULT_REASON, reasonOf, causeOf, dialogReasons, isDialogReason };
