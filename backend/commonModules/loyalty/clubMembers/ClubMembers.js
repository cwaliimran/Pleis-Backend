const mongoose = require("mongoose");


const clubMembers = new mongoose.Schema(
    {
        user: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },
        companyOrganizer: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },
        tierKey: { type: String, default: "essential" }, //tier model key: essential, preferred, premier of the company (companyOrganizer)
        pointValuePercentage: { // percentage of point value for this company
            type: Number,
            default: 0,
        },
        points: { type: Number, default: 0 }, // Current available points
        lifetimePoints: { type: Number, default: 0 }, // Total points ever earned
        level: { type: mongoose.Schema.Types.ObjectId, ref: "Tiers", default: null },
        lastEvaluated: { type: Date, default: Date.now }, // when the level last changed
        // Level held before the last promotion: a refund of the purchase that
        // promoted the member sends them back to it (refundLoyaltyReversal.js).
        previousLevel: { type: mongoose.Schema.Types.ObjectId, ref: "Tiers", default: null },
        // Set when a refund lowered the level; no further refund lowers it until the next promotion.
        levelRevisedByRefundAt: { type: Date, default: null },

        status: {
            type: String,
            enum: ["active", "inactive", "banned", "left"],
            default: "active",
        },
    },
    { timestamps: true }
);

//index to prevent duplicate club members
clubMembers.index({ user: 1, companyOrganizer: 1 }, { unique: true });


const ClubMembers = mongoose.model("ClubMembers", clubMembers);
module.exports = { ClubMembers };