const mongoose = require("mongoose");

const monriTransactionSchema = new mongoose.Schema(
  {
    orderNumber: { type: String, required: true, },
    orderType: {
      type: String,
      enum: [
        "ticketingbookings",
        "userreservations",
        "menuorders",
        "tickettransfer",
        "subscription",
      ],
      required: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      index: true,
    },
    subscriptionTypes: {
      type: [String],
      default: undefined,
    },
    paymentMethod: {
      type: String,
      enum: ["applePay", "googlePay", "card", "cash"],
      required: true,
    },
    amount: { type: Number, required: true },
    currency: { type: String, default: "EUR" },

    status: {
      type: String,
      enum: [
        "pending",
        "paid",
        "failed",
        "cancelled",
        "invalid",
        "refunded",
      ],
      default: "pending",
    },

    approvalCode: String,

    // Monri transaction id (used for refund/void)
    monriTransactionId: { type: String, index: true },

    // Saved card token
    // Legacy: no longer written. Tokens live encrypted on UserCard only (§5.1, §8).
    panToken: { type: String, index: true },

    // The guest's saved card this attempt was paid with (Monri v1.4 §9.1).
    savedCardId: { type: mongoose.Schema.Types.ObjectId, ref: "UserCard", default: null },

    // Company subscription payment (Subscription spec v3.5 §8, §9): what this payment pays for.
    // kind first | renewal | upgrade; applied once, on approval.
    subscriptionPayment: {
      type: {
        _id: false,
        companyId: { type: mongoose.Schema.Types.ObjectId, default: null },
        kind: { type: String, default: null },
        periodAmount: { type: Number, default: 0 },
        setupFee: { type: Number, default: 0 },
        upCharge: { type: Number, default: 0 },
        monthsLeft: { type: Number, default: 0 },
        plan: { type: mongoose.Schema.Types.Mixed, default: null },
        appliedAt: { type: Date, default: null },
      },
      default: undefined,
    },

    // refund info
    refundedAmount: { type: Number, default: 0 },
    // What Monri really captured (minor units) when it differs from `amount`;
    // the difference is refunded as duplicate_or_mismatch (refunds/mismatchedCapture.js).
    capturedAmount: { type: Number, default: null },
    mismatchHandledAt: { type: Date, default: null },

    rawCallback: mongoose.Schema.Types.Mixed,
    // Last time we asked Monri if this pending tx was captured.
    lastReconcileAttemptAt: Date,
  },
  { timestamps: true }
);

module.exports = mongoose.model(
  "MonriTransaction",
  monriTransactionSchema
);
