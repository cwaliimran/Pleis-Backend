const mongoose = require("mongoose");

const PromotionOrderSchema = new mongoose.Schema(
  {
    // user claiming promotion
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    // promotion source
    promotion: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Promotion",
      required: true,
    },

    // organizer club/company
    companyOrganizer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    /* =============================
       CLAIM DETAILS
    ============================== */

    promotionType: {
      type: String,
      enum: [
        "happyHour",
        "claimPromotion",
        "buyMenuItemPromotion",
        "extraPointsForItem",
        "productSale",
      ],
      required: true,
    },

    // points spent if claimPromotion
    pointsSpent: {
      type: Number,
      default: 0,
    },

    // snapshot of tier at claim time
    tierSnapshot: {
      title: String,
      entryPoints: Number,
    },

    /* =============================
       ORDER STATUS
    ============================== */
    status: {
      type: String,
      enum: [
        "claimed",
        "redeemed",
        "expired",
        "cancelled",
      ],
      default: "claimed",
    },

    /* =============================
       OPTIONAL FUTURE FIELDS
    ============================== */

    redeemedAt: {
      type: Date,
      default: null,
    },

    expiresAt: {
      type: Date,
      default: null,
    },

    // Purchase that earned it (menu item promotions): a refund of that
    // purchase takes the bonus points back and cancels it.
    source: {
      domainType: { type: String, default: undefined }, // menuorders | userreservations | ticketingorders
      entityId: { type: mongoose.Schema.Types.ObjectId, default: undefined },
    },
    // The purchased menu items the bonus counted: an items refund takes back
    // only the bonus of the items it returns.
    countedItems: {
      type: [
        {
          _id: false,
          menuItem: { type: mongoose.Schema.Types.ObjectId, ref: "MenuItem" },
          quantity: { type: Number, min: 0 },
        },
      ],
      default: undefined,
    },
    cancelledAt: { type: Date, default: null },
    cancelReason: { type: String, default: null },
  },
  { timestamps: true }
);

/* =============================
   INDEXES
============================= */

// Fast claim counting per promotion
PromotionOrderSchema.index({
  promotion: 1,
});

PromotionOrderSchema.index(
  { user: 1, promotion: 1, status: 1 }
);

// Refund: promotions a purchase earned
PromotionOrderSchema.index({ "source.entityId": 1 }, { sparse: true });

module.exports =
  mongoose.models.PromotionOrder ||
  mongoose.model("PromotionOrder", PromotionOrderSchema);
