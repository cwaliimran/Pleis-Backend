/**
 * subscription_change_log (Subscription spec v3.5 §2.1; Logging Schema v17): one row
 * per change to a subscription, separate from the payment rows. Records who and in
 * which role, the fields that moved (before / after), the monthly price before and
 * after, and effective_from — the date from which the change is charged.
 * change_type rates and lowered_price require a reason.
 */
const mongoose = require("mongoose");

const CHANGE_TYPES = ["modules", "orgs", "contract", "renewal", "rates", "prices", "lowered_price", "status", "start_date", "payment", "grace"];

const subscriptionChangeLogSchema = new mongoose.Schema(
  {
    subscriptionId: { type: mongoose.Schema.Types.ObjectId, ref: "CompanySubscription", required: true, index: true },
    companyId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    changeTypes: { type: [String], enum: CHANGE_TYPES, default: [] },
    actor: {
      _id: false,
      userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      role: { type: String, default: "system" }, // superadmin | organizer | manager | system
      name: { type: String, default: "" },
    },
    before: { type: mongoose.Schema.Types.Mixed, default: {} },
    after: { type: mongoose.Schema.Types.Mixed, default: {} },
    monthlyBefore: { type: Number, default: null },
    monthlyAfter: { type: Number, default: null },
    effectiveFrom: { type: Date, default: null },
    reason: { type: String, default: "" },
    /** A mid-term upgrade charged at once carries the payment that paid for it. */
    orderNumber: { type: String, default: null },
  },
  { timestamps: true },
);

subscriptionChangeLogSchema.index({ companyId: 1, createdAt: -1 });

module.exports = mongoose.models.SubscriptionChangeLog || mongoose.model("SubscriptionChangeLog", subscriptionChangeLogSchema);
module.exports.CHANGE_TYPES = CHANGE_TYPES;
