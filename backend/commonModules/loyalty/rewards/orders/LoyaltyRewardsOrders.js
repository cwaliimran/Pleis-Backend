const mongoose = require("mongoose");
const { customAlphabet } = require("nanoid");
const generateUniqueId = customAlphabet('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 6);

const rewardsOrderSchema = new mongoose.Schema(
    {
        bookingId: {
            type: String,
            index: true,
            default: () => `RWD-${generateUniqueId()}`, //RWD for Reward Order 
        },
        user: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },

        companyOrganizer: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: false,
            index: true,
        },

        // reward or challenge being claimed
        //rewards - directly coming from rewards
        //challenges - which user has completed they turned to rewards
        sourceType: {
            type: String,
            enum: ["rewards", "loyaltychallengesorders"],
            default: "rewards",
        },
        sourceId: {
            type: mongoose.Schema.Types.ObjectId,
            required: true,
        },

        // snapshot used to lock reward values at time of claim
        snapshot: {
            type: mongoose.Schema.Types.Mixed,
            required: true,
        },

        // points handling for redemption
        pointsUsed: { type: Number, default: 0 },

        status: {
            type: String,
            enum: ["pending", "completed", "expired"], // pending - initial state when user has added to wallet, completed - reward claimed successfully, expired - reward claim expired without completion
            default: "pending",
        },
        redeemedAt: { type: Date, default: null },
        redeemedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            default: null,
        },

        // Taken back because the purchase that completed the challenge was refunded
        // (status goes to expired; refundLoyaltyReversal.js).
        revokedAt: { type: Date, default: null },
        revokedReason: { type: String, default: null },
    },
    { timestamps: true }
);

const RewardsOrders = mongoose.model("LoyaltyRewardsOrders", rewardsOrderSchema);

module.exports = { RewardsOrders };
