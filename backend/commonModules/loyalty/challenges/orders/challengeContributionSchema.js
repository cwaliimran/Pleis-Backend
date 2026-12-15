const mongoose = require("mongoose");

/**
 * One purchase's share of a challenge order's progress (club and global
 * challenges). `reversed` is the part a refund has taken back.
 *
 * `raw` is what the purchase brought (3 cappuccinos, 73 points) when the
 * target capped what counted (`value`); a partial refund first takes back the
 * part that never counted. `ref` is the menu item a buyMenuItem challenge
 * counted, so an items refund takes back only that item's quantity.
 */
const challengeContributionSchema = new mongoose.Schema(
  {
    domainType: { type: String, required: true }, // menuorders | userreservations | ticketingorders
    entityId: { type: mongoose.Schema.Types.ObjectId, required: true },
    value: { type: Number, required: true, min: 0 },
    reversed: { type: Number, default: 0, min: 0 },
    raw: { type: Number, default: null, min: 0 },
    rawReversed: { type: Number, default: 0, min: 0 },
    ref: { type: mongoose.Schema.Types.ObjectId, default: null },
    at: { type: Date, default: Date.now },
  },
  { _id: false },
);

module.exports = { challengeContributionSchema };
