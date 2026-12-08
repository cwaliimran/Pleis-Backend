const mongoose = require("mongoose");

/**
 * One run of the daily document reconciliation (#25, Billko v2.9 §13.3).
 * Read-only report: exceptions are listed for operations, nothing is changed.
 */
const exceptionSchema = new mongoose.Schema(
  {
    code: {
      type: String,
      enum: [
        "DOCUMENT_WITHOUT_CAPTURE",
        "CAPTURE_WITHOUT_DOCUMENT",
        // phase 4 (Billko v3.5 §13.3)
        "CONFIRMATION_WITHOUT_PDF",
        "CONFIRMATION_EMAIL_BOUNCED",
        "REFUND_WITHOUT_DOCUMENT",
        "REFUND_WITHOUT_EMAIL",
        "REFUND_EMAIL_BOUNCED",
        "SERVICE_FEE_STORNO",
        "CANCEL_FEE_INVOICE_MISSING",
        // phase 5 (Billko v3.5 §13.3)
        "DOCUMENT_FOR_DECLINED_REFUND",
        "FEE_NOT_ON_COMMISSION_INVOICE",
      ],
      required: true,
    },
    /** Held by a switched-off Billko flag: listed, not counted against "ok". */
    expected: { type: Boolean, default: false },
    note: { type: String, default: "" },
    ledgerEntryId: { type: mongoose.Schema.Types.ObjectId, default: null },
    documentType: { type: String, default: "" },
    documentId: { type: mongoose.Schema.Types.ObjectId, default: null },
    documentNumber: { type: String, default: "" },
    module: { type: String, default: "" },
    orderId: { type: mongoose.Schema.Types.ObjectId, default: null },
    orderReference: { type: String, default: "" },
    issuedAt: { type: Date, default: null },
  },
  { _id: false },
);

const documentReconciliationReportSchema = new mongoose.Schema(
  {
    runAt: { type: Date, required: true, index: true },
    trigger: { type: String, enum: ["cron", "manual"], default: "cron" },
    ok: { type: Boolean, required: true },
    summary: { type: Object, default: {} },
    exceptions: { type: [exceptionSchema], default: [] },
    truncated: { type: Boolean, default: false },
  },
  { timestamps: true },
);

module.exports =
  mongoose.models.DocumentReconciliationReport ||
  mongoose.model("DocumentReconciliationReport", documentReconciliationReportSchema);
