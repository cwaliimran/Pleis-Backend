const mongoose = require("mongoose");

const userGlobalWalletSchema = new mongoose.Schema(
    {
        user: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },

        global: {
            points: { type: Number, default: 0 }, // Current available points
            lifetimePoints: { type: Number, default: 0 }, // Total points ever earned
            level: { type: mongoose.Schema.Types.ObjectId, ref: "GlobalStatusLevels", default: null },
            lastEvaluated: { type: Date, default: Date.now }, // when the level last changed
            // Level held before the last promotion: a refund of the purchase that
            // promoted the member sends them back to it (refundLoyaltyReversal.js).
            previousLevel: { type: mongoose.Schema.Types.ObjectId, ref: "GlobalStatusLevels", default: null },
            // Set when a refund lowered the level; no further refund lowers it until the next promotion.
            levelRevisedByRefundAt: { type: Date, default: null },
        }

    },
    {
        timestamps: true,
    }
);

const UserGlobalWallet = mongoose.model("UserGlobalWallet", userGlobalWalletSchema);

module.exports = { UserGlobalWallet };