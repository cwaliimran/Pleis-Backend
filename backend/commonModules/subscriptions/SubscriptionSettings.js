const mongoose = require("mongoose");

// ---------------------------------------------------------
// MODULE PRICING
// ---------------------------------------------------------
const modulePricingSchema = new mongoose.Schema({
  module: { type: String, required: true },  // ordering | loyalty | reservations | analytics
  price: { type: Number, required: true },   // monthly price
});

// ---------------------------------------------------------
// BUNDLE DISCOUNTS (2 or 3 modules selected)
// ---------------------------------------------------------
const bundleDiscountSchema = new mongoose.Schema({
  twoModules: { type: Number, default: 0 },     // discount % for 2 modules
  threeModules: { type: Number, default: 0 },   // discount % for 3 modules
});

// ---------------------------------------------------------
// MULTI-ORGANIZATION DISCOUNTS (fixed org count values)
// ---------------------------------------------------------
const multiOrgPricingSchema = new mongoose.Schema({
  oneOrg: { type: Number, default: 0 },
  twoOrgs: { type: Number, default: 0 },
  threeOrgs: { type: Number, default: 0 },
  fourOrgs: { type: Number, default: 0 },
  fiveOrgs: { type: Number, default: 0 },
  sixPlusOrgs: { type: Number, default: 0 },

});

// ---------------------------------------------------------
// YEARLY BILLING DISCOUNT
// ---------------------------------------------------------
const yearlyDiscountSchema = new mongoose.Schema({
  discountPercent: { type: Number, default: 0 },   // Example: 15%
});
const commissionSchema = new mongoose.Schema({
  orderingCommission: { type: Number, default: 0 },
  ticketingCommission: { type: Number, default: 0 },
  reservationCommission: { type: Number, default: 0 },
  /**
   * Processing fee (Subscription v3.5 §1.1): % of the amount Pleis actually
   * captures, ordering and reservations only. Empty → platform default
   * (PLEIS_PROCESSING_RATE, else 1.5 % as in the prototype).
   */
  processingFee: { type: Number, default: undefined },
  /** Reservation commission floor and cap, EUR (Price Management "Reservation floor & cap"). */
  reservationCommissionFloor: { type: Number, default: undefined },
  reservationCommissionCap: { type: Number, default: undefined },
  /**
   * RETIRED by Subscription v3.0 §1.1: the tip carries the processing fee and no
   * commission, and off-app orders carry the ordering commission. No longer read
   * by the ledger (stored values are kept).
   */
  tipCommission: { type: Number, default: 0 },
  offAppOrderingCommission: { type: Number, default: 0 },
});
// ---------------------------------------------------------
// MAIN SUBSCRIPTION SETTINGS DOCUMENT
// ---------------------------------------------------------
const subscriptionSettingsSchema = new mongoose.Schema(
  {
    modulePricing: [modulePricingSchema],        // list of module pricing entries

    bundleDiscounts: bundleDiscountSchema,       // fixed bundle discount object

    multiOrgPricing: multiOrgPricingSchema,      // fixed multi-org pricing object

    yearlyDiscount: yearlyDiscountSchema,        // term discount, Annual and Two-year alike (spec v3.5 §1)
    commissions: commissionSchema,                // commission object

    // Subscription spec v3.5 §1, §1.1, §4 (Price Management order: billing setup fee,
    // module pricing with the ticketing service fee, commission rates with the
    // processing fee, floor & cap and free allowance, discounts).
    billingSetupFee: { type: Number, default: undefined }, // EUR, one-time per Company
    ticketingServiceFee: {
      _id: false,
      rate: { type: Number, default: undefined }, // %
      fix: { type: Number, default: undefined }, // EUR
      vat: { type: Number, default: undefined }, // %
    },
    freeAllowance: {
      _id: false,
      reservations: { type: Number, default: undefined }, // per Company and calendar month
      orders: { type: Number, default: undefined },
    },
  },
  {
    timestamps: true,
  }
);

// Export Model
module.exports.SubscriptionSettings = mongoose.model(
  "SubscriptionSettings",
  subscriptionSettingsSchema
);
