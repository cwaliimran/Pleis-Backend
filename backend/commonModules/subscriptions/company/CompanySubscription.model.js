/**
 * The subscription of a Company (Subscription spec v3.5 §2). "Company" is the
 * organizer company user (companyOrganizer); one subscription per Company.
 *
 * px / comm / svc / allow are the override layer: empty (null) inherits the
 * platform default of Price Management, a set value replaces it for this Company.
 * Percent values are percents (5 = 5 %), amounts are euros. comm.resFloor and
 * comm.resCap are the reservation commission floor and cap in euros (0 cap = no cap).
 *
 * The organizer user's activeSubscription is kept in step (modules, orgs, status)
 * while module gating still reads it.
 */
const mongoose = require("mongoose");

const num = { type: Number, default: null };

const planSchema = new mongoose.Schema(
  {
    modules: { type: [String], enum: ["ordering", "reservations", "ticketing", "loyalty"], default: [] },
    orgs: { type: Number, default: 1, min: 1 },
    contract: { type: String, enum: ["monthly", "annual", "twoyear"], default: "monthly" },
  },
  { _id: false },
);

const companySubscriptionSchema = new mongoose.Schema(
  {
    companyId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    contractHolderUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    contractNumber: { type: String, default: null },

    modules: { type: [String], enum: ["ordering", "reservations", "ticketing", "loyalty"], default: [] },
    orgs: { type: Number, default: 1, min: 1 },
    contract: { type: String, enum: ["monthly", "annual", "twoyear"], default: "monthly" },

    startDate: { type: Date, default: null }, // first approved payment (§3)
    currentPeriodStart: { type: Date, default: null },
    nextDueAt: { type: Date, default: null }, // end of the current period (§3)
    status: { type: String, enum: ["Active", "Inactive"], default: "Active" },
    renewalMode: { type: String, enum: ["automatic", "manual"], default: "manual" },
    billingState: { type: String, enum: ["current", "past_due"], default: "current" },
    graceUntil: { type: Date, default: null },
    remindersSent: { type: [Number], default: [] }, // grace days 1, 5, 9 of the open period

    px: { _id: false, ordering: num, reservations: num, loyalty: num, billing: num },
    comm: { _id: false, ordering: num, ticketing: num, reservations: num, proc: num, resFloor: num, resCap: num },
    svc: { _id: false, rate: num, fix: num, vat: num },
    allow: { _id: false, res: num, ord: num },
    lowered: {
      _id: false,
      pct: { type: Number, default: 0 },
      setBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      setAt: { type: Date, default: null },
      reason: { type: String, default: "" },
    },

    billingSetupPaidAt: { type: Date, default: null },
    /** Monri card token for automatic renewal (Monri v1.9 §5.2); stored encrypted. */
    cardTokenEncrypted: { type: String, default: null },
    cardLabel: { type: String, default: null },

    /** Applies at the next due date (§9): a monthly change, a downgrade, an interval change. */
    pendingChange: { type: planSchema, default: null },
    pendingChangeAt: { type: Date, default: null },
    /** A term-contract upgrade waiting for its payment (§9): active once paid. */
    pendingUpgrade: {
      type: new mongoose.Schema(
        {
          plan: { type: planSchema, required: true },
          dueNow: Number,
          upCharge: Number,
          setupFee: Number,
          monthsLeft: Number,
          orderNumber: String,
          requestedAt: Date,
        },
        { _id: false },
      ),
      default: null,
    },
    /** Monri order number of a payment started and not yet answered. */
    openPaymentOrderNumber: { type: String, default: null },
    lastPaidAt: { type: Date, default: null },
    migratedFromUserAt: { type: Date, default: null },
  },
  { timestamps: true },
);

companySubscriptionSchema.index({ status: 1, nextDueAt: 1 });
companySubscriptionSchema.index({ billingState: 1, graceUntil: 1 });

module.exports = mongoose.models.CompanySubscription || mongoose.model("CompanySubscription", companySubscriptionSchema);
