const mongoose = require("mongoose");

/**
 * One refund (Logging Schema v17 payment_log, attempt_kind = refund; Monri
 * v1.9 §6.9). Holds the request, the amounts shown in the dialog, the Monri
 * answer and the side effects done after approval. Its reverse ledger row is
 * `reverseEntryId` (entryKey refund:<attempt id>).
 *
 * status
 *   pending              written, Monri not asked yet (or being asked)
 *   waiting_live_switch  MONRI_LIVE_REFUND_ENABLED off: goes out when it is switched on
 *   retry                not delivered (Cloudflare 521–523): safe retry after 10 min (automatic refunds)
 *   not_sent             a dialog refund that never reached Monri: nothing refunded, the
 *                        original is released and the refund can be started again
 *   unknown              no definite answer: blocks the original until resolved
 *   approved             money returned (or voucher-only); side effects run
 *   declined             Monri said no, or returned an earlier refund: nothing issued
 */
const REFUND_ATTEMPT_STATUSES = ["pending", "waiting_live_switch", "retry", "unknown", "approved", "declined", "not_sent"];

const refundAttemptSchema = new mongoose.Schema(
  {
    idempotencyKey: { type: String, required: true },
    module: { type: String, enum: ["ORDERING", "RESERVATION", "TICKETING", "SUBSCRIPTION"], required: true },
    originalEntryId: { type: mongoose.Schema.Types.ObjectId, ref: "PaymentLedgerEntry", required: true, index: true },
    reverseEntryId: { type: mongoose.Schema.Types.ObjectId, ref: "PaymentLedgerEntry", default: null },
    penaltyEntryId: { type: mongoose.Schema.Types.ObjectId, ref: "PaymentLedgerEntry", default: null },
    orderId: { type: mongoose.Schema.Types.ObjectId, index: true },
    monriOrderNumber: { type: String, default: null },

    reasonCode: { type: String, required: true },
    causedBy: { type: String, enum: ["guest", "organizer", "pleis", null], default: null },
    note: { type: String, default: "" },
    mode: { type: String, enum: ["full", "amount", "items"], required: true },
    items: [
      {
        _id: false,
        lineId: String,
        title: String,
        quantity: Number,
        amountCents: Number,
      },
    ],
    /** Where it was started: dialog, order_reject, reservation_cancel, guest_cancel, late_capture, event_cancel, chargeback, legacy. */
    source: { type: String, default: "dialog" },
    channel: { type: String, enum: ["monri", "voucher", "chargeback", "offapp"], required: true },

    amounts: {
      _id: false,
      baseCents: Number, // C
      tipCents: Number,
      commissionCents: Number, // commission_C
      p1Cents: Number,
      p2Cents: Number,
      guestGetsCents: Number,
      cardCents: Number,
      voucherReleasedCents: Number,
      guestRetainedCents: Number,
      refundProcessingFeeCents: Number,
      organizerCostCents: Number,
      penaltyCents: Number,
      closes: Boolean,
    },

    actor: {
      _id: false,
      userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      role: { type: String, default: "system" }, // superadmin | organizer | manager | staff | guest | system
      name: { type: String, default: "" },
      via: { type: String, default: null }, // web_admin_app | mobile_staff_app | guest_app | system
    },

    status: { type: String, enum: REFUND_ATTEMPT_STATUSES, default: "pending", index: true },
    monri: {
      _id: false,
      attempts: { type: Number, default: 0 },
      refundId: { type: String, default: null },
      response: { type: mongoose.Schema.Types.Mixed, default: null },
      lastError: { type: String, default: null },
      nextRetryAt: { type: Date, default: null },
    },
    refundNumber: { type: String, default: null },
    approvedAt: { type: Date, default: null },
    declinedAt: { type: Date, default: null },
    /** Declined: the superadmin excludes the original from payout and settles outside the app (§6.9). */
    needsExclusion: { type: Boolean, default: false },

    /** Done after approval, each once: timestamps or { error } for operations. */
    sideEffects: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);

refundAttemptSchema.index({ idempotencyKey: 1 }, { unique: true });
refundAttemptSchema.index({ status: 1, "monri.nextRetryAt": 1 });

module.exports = mongoose.model("RefundAttempt", refundAttemptSchema);
module.exports.REFUND_ATTEMPT_STATUSES = REFUND_ATTEMPT_STATUSES;
