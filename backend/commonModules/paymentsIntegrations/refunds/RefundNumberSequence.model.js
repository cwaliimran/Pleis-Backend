const mongoose = require("mongoose");
const moment = require("moment-timezone");

/**
 * Refund ID RF-YYYY-NNNNNN (Logging Schema v17 refund_number; Monri v1.9 §6.6),
 * sequential per calendar year in Europe/Zagreb. Allocated when Monri approves,
 * so a declined refund never takes a number and the guest-facing sequence has
 * no gaps.
 */
const refundNumberSequenceSchema = new mongoose.Schema(
  {
    _id: { type: String }, // rf_<year>
    seq: { type: Number, default: 0 },
  },
  { timestamps: true },
);

const RefundNumberSequence = mongoose.model("RefundNumberSequence", refundNumberSequenceSchema);

async function allocateRefundNumber(session) {
  const year = moment().tz("Europe/Zagreb").year();
  const doc = await RefundNumberSequence.findOneAndUpdate(
    { _id: `rf_${year}` },
    { $inc: { seq: 1 } },
    { upsert: true, new: true, ...(session ? { session } : {}) },
  );
  return `RF-${year}-${String(doc.seq).padStart(6, "0")}`;
}

module.exports = RefundNumberSequence;
module.exports.allocateRefundNumber = allocateRefundNumber;
