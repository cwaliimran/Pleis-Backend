const mongoose = require("mongoose");

/**
 * psp_rate — the master gateway rate, versioned (Logging Schema v17 `psp_rate`).
 * Global and superadmin only: never per Company, never on an organizer screen
 * (Subscription v3.5 §1.1 gateway_cost). The row with the latest validFrom at or
 * before the capture time is copied to transactions.gateway_rate_snapshot.
 */
const pspRateSchema = new mongoose.Schema(
  {
    provider: { type: String, default: "monri", index: true },
    /** Fraction, Decimal(6,4): 0.0100 = 1 %. */
    rate: { type: Number, required: true, min: 0, max: 1 },
    /** Optional fixed per-transaction component (v17 note); not applied yet. */
    fixedCents: { type: Number, default: 0 },
    validFrom: { type: Date, required: true, index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    note: { type: String, default: "" },
  },
  { timestamps: true },
);

pspRateSchema.index({ provider: 1, validFrom: -1 });

module.exports = mongoose.models.PspRate || mongoose.model("PspRate", pspRateSchema);
