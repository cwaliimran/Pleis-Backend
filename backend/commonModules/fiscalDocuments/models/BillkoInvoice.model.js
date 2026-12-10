const mongoose = require("mongoose");

const billkoInvoiceSchema = new mongoose.Schema(
  {
    kind: {
      type: String,
      enum: [
        "service_fee",
        "tickets",
        "menu_items",
        "reservation",
        "subscription",
        "commission",
        "refund_storno",
        // Phase 5 (Billko v3.5 §4.5, §9.5, §9.7, §12): documents of an approved refund,
        // orderNumber = the reverse ledger row id (§13.2).
        "ticket_storno", // whole ticket invoice cancelled (POST /invoices/refund)
        "ticket_correction", // some tickets: create-invoice, transactionType 1
        "cancel_fee", // guest-cancelled reservation: what Pleis keeps, to the guest
        "subscription_refund", // subscription invoice refunded (full or partial)
      ],
      required: true,
    },
    /** original | storno | correction | cancel_fee (Logging Schema v17 billko_invoice_log.invoice_role). */
    invoiceRole: { type: String, default: "original" },
    /** 0 Sale, 1 Refund (Billko §11.2). */
    transactionType: { type: Number, default: 0 },
    /** The reverse ledger row a refund document belongs to. */
    reverseEntryId: { type: mongoose.Schema.Types.ObjectId, ref: "PaymentLedgerEntry", default: null, index: true },
    /** The invoice a storno / correction / refund invoice cancels. */
    cancelsInvoiceId: { type: mongoose.Schema.Types.ObjectId, ref: "BillkoInvoice", default: null, index: true },
    /** Cancel fee buyer: reservation_checkout | account_profile (§9.7). */
    billingSource: { type: String, default: null },
    /** Commission eRačun (§9.3; Logging Schema v17): set by the Fiscalize run. */
    fiscalizeRunId: { type: String, default: null, index: true },
    statementIds: { type: [String], default: undefined },
    amountDueCents: { type: Number, default: null },
    amountRetainedCents: { type: Number, default: null },
    seller: {
      type: String,
      enum: ["pleis", "organizer"],
      required: true,
    },
    orderType: {
      type: String,
      enum: [
        "ticketingbookings",
        "userreservations",
        "menuorders",
        "subscription",
        "commission",
      ],
      required: true,
    },
    orderNumber: { type: String, required: true, index: true },
    orderId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    organization: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Organizations",
    },
    companyOrganizer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
    billkoId: { type: String, index: true },
    invoiceNumber: { type: String, index: true },
    fiscalizationNumber: { type: String },
    // Croatian ZKI (zaštitni kod izdavatelja). Billko may send as
    // fiscalProtectionCode, zki, or ZKI.
    fiscalProtectionCode: { type: String, default: "" },
    invoicePreviewLink: { type: String },
    status: {
      type: String,
      enum: ["pending", "created", "fiscalized", "fiscalization_failed", "refunded"],
      default: "pending",
    },
    amount: { type: Number, default: 0 },
    currency: { type: String, default: "EUR" },
    taxRateLabels: { type: [String], default: [] },
    pdfStorageKey: { type: String },
    pdfFileUrl: { type: String },
    pdfFileName: { type: String },
    pdfEmailedAt: { type: Date, default: null },
    rawResponse: { type: mongoose.Schema.Types.Mixed },
    lastError: { type: String },
    /** Imperial Lake document id (integer as string) when known. */
    lakeDocumentId: { type: String, default: "", index: true },
    paymentReportedAt: { type: Date, default: null },
    paymentReport: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: true },
);

billkoInvoiceSchema.index({ orderNumber: 1, kind: 1 }, { unique: true });

module.exports = mongoose.model("BillkoInvoice", billkoInvoiceSchema);
