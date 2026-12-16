const mongoose = require("mongoose");

/**
 * Payment ledger row — one row per money event (Logging Schema v17
 * `transactions`; Payout Definition v16 §2.1, §4.2). Written idempotently on
 * `entryKey`. The fee split is computed once at write time (feeModel.js) from
 * snapshotted rates and stored; lists, exports and statements read it as is.
 *
 * Field naming: camelCase in Mongo (payoutStatus, statementId, …).
 * Doc equivalents: payout_status, statement_id, payout_paid_at,
 * fiscalization_status, fiscalized_at, gateway_cost.
 *
 * Tip split rates and unspent-voucher payout remain OPEN product decisions —
 * tipAmountCents is stored when present; do not invent organizer tip ownership.
 */
const PAYOUT_STATUSES = ["HELD", "PENDING", "PAID", "EXCLUDED"];

/** v17 transaction_type (module is derived from it; `module` is kept for queries). */
const TRANSACTION_TYPES = [
  "ticketing_purchase",
  "ticketing_transfer",
  "ticketing_refund",
  "reservation_purchase",
  "reservation_refund",
  "reservation_commission",
  "reservation_cancel_penalty",
  "ordering_purchase",
  "ordering_refund",
  "loyalty_reward_redemption",
  "subscription_payment",
  "subscription_refund",
  "balance_carry",
];
/** v17 transactions.status — independent of paymentStatus (the Monri outcome). */
const TRANSACTION_STATUSES = [
  "pending",
  "awaiting_confirmation",
  "awaiting_payment",
  "completed",
  "failed",
  "cancelled",
  "expired",
  "refunded",
];
/** v17 document_status. NONE is terminal and correct on the off-app track. */
const DOCUMENT_STATUSES = ["NONE", "PENDING", "GENERATED", "FAILED"];
const REFUND_CAUSES = ["guest", "organizer", "pleis"];
const FISCALIZATION_STATUSES = [
  "NOT_FISCALIZED",
  "FISCALIZED",
  "FISCALIZATION_FAILED",
];

/** A sub-schema: its field `type` (person | company) would read as a type declaration inline. */
const billingSnapshotSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ["person", "company"] },
    firstName: String,
    lastName: String,
    companyName: String,
    taxId: String,
    email: String,
    street: String,
    streetNumber: String,
    city: String,
    postalCode: String,
    country: String,
  },
  { _id: false },
);

const paymentLedgerEntrySchema = new mongoose.Schema(
  {
    schemaVersion: { type: Number, default: 17 },
    /**
     * Idempotency key, unique (replaces the unique { orderId, module }):
     *   purchase:<MODULE>:<orderId> · refund:<refundAttemptId> ·
     *   res_commission:<reservationId> · res_penalty:<reservationId> ·
     *   carry:<statementId>:<companyId> · carry_rest:<fiscalizeRunId>:<companyId>
     */
    entryKey: { type: String },
    transactionType: { type: String, enum: TRANSACTION_TYPES, index: true },
    status: { type: String, enum: TRANSACTION_STATUSES, default: "completed", index: true },
    /** reverse → original; commission / penalty → prepayment; carry rest → invoiced carry. */
    linkedEntryId: { type: mongoose.Schema.Types.ObjectId, ref: "PaymentLedgerEntry", default: null, index: true },
    /** Not set on balance_carry rows (no order behind them). */
    orderId: { type: mongoose.Schema.Types.ObjectId, index: true },
    orderType: {
      type: String,
      enum: [
        "ticketingbookings",
        "userreservations",
        "menuorders",
        "subscription",
        "tickettransfer",
      ],
    },
    module: {
      type: String,
      enum: ["TICKETING", "ORDERING", "RESERVATION", "SUBSCRIPTION"],
      required: true,
    },
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organizations" },
    companyOrganizer: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    provider: { type: String, default: "monri" },
    providerTransactionId: { type: String, index: true },
    confirmationNumber: { type: String, index: true },
    /** Gross received from customer, integer minor units (cents). */
    amountCents: { type: Number, required: true },
    /** Ordering tip (napojnica) portion in cents; 0 if none. */
    tipAmountCents: { type: Number, default: 0 },
    /**
     * Gateway keeps 1% of received — Pleis cost, never organizer's.
     * gatewayCostCents = round(amountCents * 0.01). Stored for §4 foundation.
     */
    gatewayCostCents: { type: Number, default: 0 },
    currency: { type: String, default: "EUR" },
    paymentStatus: { type: String, required: true },
    paymentMethod: { type: String },
    cardLast4: { type: String, default: null },
    cardBrand: { type: String, default: null },
    /** Capture time (money received). Prefer over createdAt for statement periods. */
    capturedAt: { type: Date, default: Date.now },

    // --- v17 money split, STORED at write time (never recomputed on read) ---
    /** Order amount without tip (ordering), ticket price + service fee (ticketing), prepaid (reservation). */
    grossCents: { type: Number, default: null },
    voucherAppliedCents: { type: Number, default: 0 },
    serviceFeeCents: { type: Number, default: 0 },
    /** gross + tip − voucher; 0 off-app and on commission / penalty / carry rows. */
    capturedCents: { type: Number, default: null },
    commissionCents: { type: Number, default: null },
    processingFeeCents: { type: Number, default: null },
    organizerNetCents: { type: Number, default: null },
    pleisNetCents: { type: Number, default: null },
    rates: {
      commission: { type: Number, default: null },
      processing: { type: Number, default: null },
      gateway: { type: Number, default: null },
      floorCents: { type: Number, default: null },
      capCents: { type: Number, default: null },
      /** price_management | platform_default | company | backfill | backfill_statement */
      source: { type: String, default: null },
      pspRateId: { type: mongoose.Schema.Types.ObjectId, default: null },
    },
    commissionWaivedByAllowance: { type: Boolean, default: false },
    /**
     * Reservation prepayment written from 16.12.2026: its commission is on this row
     * (feeModel.reservationPurchase), so check-in / no-show writes no commission row.
     * false on older prepayments, which get theirs at check-in or no-show.
     */
    commissionOnPurchase: { type: Boolean, default: false },
    /** When the service completed (v17 payout_eligible_at). */
    payoutEligibleAt: { type: Date, default: null, index: true },
    /** Reservation prepayment: end of the free cancellation window at booking (policy snapshot). */
    freeCancelUntil: { type: Date, default: null },
    documentStatus: { type: String, enum: DOCUMENT_STATUSES, default: "PENDING", index: true },
    documentGeneratedAt: { type: Date, default: null },

    // --- Refunds (written in phase 2; declared now so the list can filter) ---
    /** On an original: running totals of the refunded / in-flight base (the partial-refund lock). */
    refundedBaseCents: { type: Number, default: 0 },
    refundPendingBaseCents: { type: Number, default: 0 },
    /** On an original: the refund attempt in flight (one at a time, Monri v1.9 §6.9). */
    refundInFlightId: { type: mongoose.Schema.Types.ObjectId, default: null },
    /** On an original: a refund with an unknown Monri answer blocks further refunds until resolved. */
    refundUnknown: { type: Boolean, default: false },
    refund: {
      type: {
        _id: false,
        channel: { type: String, enum: ["monri", "voucher", "chargeback", "offapp"] },
        reasonCode: { type: String },
        causedBy: { type: String, enum: REFUND_CAUSES },
        baseCents: { type: Number },
        processingFeeCents: { type: Number },
        guestRetainedCents: { type: Number },
        /** Off-app refund of a row the off-app batch never billed: the pair stays out of the batch. */
        offAppNetsOriginal: { type: Boolean },
        number: { type: String },
        emailSentAt: { type: Date },
        /** Refund email delivery (phase 4): Mailgun id of the first send, mapped by api/mailgunWebhook.js. */
        emailTo: { type: String },
        emailMessageId: { type: String },
        /** sent | delivered | bounced */
        emailDeliveryStatus: { type: String },
        /** Explicit resends (admin panel / app), logged; emailSentAt is not changed by them. */
        emailResends: {
          type: [
            {
              _id: false,
              at: Date,
              actorId: mongoose.Schema.Types.ObjectId,
              actorRole: String,
              channel: String,
              to: String,
              messageId: String,
              deliveryStatus: String,
              ok: Boolean,
              error: String,
            },
          ],
          default: undefined,
        },
        /** Billko document of this refund (phase 5): ticket storno / correction, cancel fee or subscription refund invoice. */
        billkoInvoiceId: { type: mongoose.Schema.Types.ObjectId, ref: "BillkoInvoice" },
        billkoInvoiceNumber: { type: String },
        billkoKind: { type: String },
        note: { type: String },
        initiatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        voucherReleasedCents: { type: Number },
      },
      default: undefined,
    },
    /** balance_carry: the statement the negative position was carried from (phase 6). */
    carriedFromStatementId: { type: String, default: null },

    // --- Payout tracking (v5 §2.1) ---
    payoutStatus: {
      type: String,
      enum: PAYOUT_STATUSES,
      default: "PENDING",
      index: true,
    },
    /** FK to statement / PayoutBatch while PENDING or after PAID. */
    statementId: { type: String, default: null, index: true },
    payoutPaidAt: { type: Date, default: null },
    /** Legacy alias kept for early stub consumers; prefer statementId. */
    payoutBatchId: { type: String, default: null, index: true },

    // --- Fiscalize batch (v5 §3.6) — not run on statement confirm ---
    fiscalizationStatus: {
      type: String,
      enum: FISCALIZATION_STATUSES,
      default: "NOT_FISCALIZED",
      index: true,
    },
    fiscalizedAt: { type: Date, default: null },

    /**
     * Off-app track (Payout §3.7) — mutually exclusive with payout selection.
     * Cash / external POS: paymentChannel=offapp; never enters pain.001.
     */
    paymentChannel: {
      type: String,
      enum: ["pleis", "offapp"],
      default: "pleis",
      index: true,
    },
    offAppFiscalizationStatus: {
      type: String,
      enum: ["NOT_FISCALIZED", "FISCALIZED", "FISCALIZATION_FAILED"],
      default: undefined,
    },
    offAppBatchId: { type: String, default: null, index: true },

    excludedAt: { type: Date, default: null },
    excludedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    exclusionReason: { type: String, default: null },

    invoiceIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "BillkoInvoice" }],
    /** Logging Schema v17 Party 2: the organizer as printed on the documents, at capture. */
    organizerSnapshot: {
      type: {
        _id: false,
        legalName: String,
        taxId: String,
        address: String,
        venueName: String,
      },
      default: undefined,
    },
    /** Logging Schema v17 Party 3: the buyer, split as Billko billingInformation, at capture. */
    billingSnapshot: { type: billingSnapshotSchema, default: undefined },
    /**
     * subscription_payment: what it paid for (Subscription transactions list):
     * { type: first_payment | renewal | upgrade, description, periodStart, periodEnd, contract, modules }.
     */
    subscription: { type: mongoose.Schema.Types.Mixed, default: undefined },
    notes: { type: String, default: "" },
  },
  { timestamps: true },
);

paymentLedgerEntrySchema.index({ organization: 1, createdAt: -1 });
paymentLedgerEntrySchema.index({ companyOrganizer: 1, createdAt: -1 });
// Idempotency (v17). Partial so rows written before the backfill (no key yet)
// do not collide. The old unique { orderId, module } index is dropped by
// scripts/migrateLedgerV17.js --apply --indexes; it blocked every row after the first.
paymentLedgerEntrySchema.index(
  { entryKey: 1 },
  { unique: true, partialFilterExpression: { entryKey: { $type: "string" } } },
);
paymentLedgerEntrySchema.index({ transactionType: 1, capturedAt: -1 });
// Guest Wallet > Transaction history (#63): the guest's own rows, newest first.
paymentLedgerEntrySchema.index({ user: 1, createdAt: -1 });
paymentLedgerEntrySchema.index({
  payoutStatus: 1,
  statementId: 1,
  capturedAt: -1,
});
// Mailgun delivery webhook → refund email (phase 4).
paymentLedgerEntrySchema.index({ "refund.emailMessageId": 1 }, { sparse: true });
paymentLedgerEntrySchema.index({ "refund.emailResends.messageId": 1 }, { sparse: true });

module.exports = mongoose.model("PaymentLedgerEntry", paymentLedgerEntrySchema);
module.exports.PAYOUT_STATUSES = PAYOUT_STATUSES;
module.exports.FISCALIZATION_STATUSES = FISCALIZATION_STATUSES;
module.exports.TRANSACTION_TYPES = TRANSACTION_TYPES;
module.exports.TRANSACTION_STATUSES = TRANSACTION_STATUSES;
module.exports.DOCUMENT_STATUSES = DOCUMENT_STATUSES;
module.exports.REFUND_CAUSES = REFUND_CAUSES;
