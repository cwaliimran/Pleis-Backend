const mongoose = require("mongoose");

/**
 * Who opened, downloaded or resent which document (Billko v3.5 §10.3: "Every
 * download writes an audit entry: actor, timestamp, document type, document id,
 * transaction id"; §8.6 / #36 / #72: resends are logged). Append only.
 */
const documentAuditLogSchema = new mongoose.Schema(
  {
    action: {
      type: String,
      enum: ["view", "download", "zip", "resend_confirmation", "resend_refund_email"],
      required: true,
    },
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    actorRole: { type: String, default: null }, // admin | organizer | manager | user
    channel: { type: String, default: null }, // admin | organizer | app
    documentType: { type: String, default: null }, // payment_confirmation | cancellation_confirmation | invoice:<kind> | refund_email
    documentId: { type: String, default: null },
    documentNumber: { type: String, default: null },
    transactionId: { type: String, default: null, index: true }, // ledger entry id
    ok: { type: Boolean, default: true },
    error: { type: String, default: null },
    meta: { type: mongoose.Schema.Types.Mixed, default: undefined },
    at: { type: Date, default: Date.now, index: true },
  },
  { versionKey: false },
);

module.exports =
  mongoose.models.DocumentAuditLog || mongoose.model("DocumentAuditLog", documentAuditLogSchema);
