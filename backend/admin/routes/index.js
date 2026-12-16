const express = require("express");
const auth = require("../../middlewares/authMiddleware");
const roleMiddleware = require("../../middlewares/roleMiddleware");
const router = express.Router();
router.use("/", require("../../routes/index"));
router.use(auth, roleMiddleware(["admin"]));
router.use("/settings", require("../settings/adminSettingsRoutes"));
router.use("/legal-documents", require("../../commonModules/legal/legalAdminRoutes"));
router.use("/suppliers", require("../suppliers/suppliersRoutes"));
router.use("/tags-types", require("../tagTypes/tagTypesRoutes"));
router.use("/tags", require("../tags/tagsRoutes"));
router.use("/categories", require("../categories/categoriesRoutes"));
router.use("/venues", require("../venues/venuesRoutes"));
router.use("/venue-types", require("../venueTypes/venueTypesRoutes"));
router.use("/features", require("../features/featureRoutes"));
router.use("/tiers", require("../tiers/tiersRoutes"));
router.use("/popular-events", require("../browserControl/popularEvents/popularEventsRoutes"));
router.use("/top-picks", require("../browserControl/topPicksOrganizations/topPicksOrganizationsRoutes"));
router.use("/custom-categories", require("../customCategories/customCategoriesRoutes"));
router.use("/pinned-content", require("../pinnedContent/pinnedContentRoutes"));
router.use("/banners", require("../bannerControl/bannerControlsRoutes"));
router.use("/users", require("../usersManagement/usersRoutes"));
router.use("/events", require("../events/eventRoutes"));
router.use("/events-analytics", require("../events/analytics/analyticsRoutes"));


//menu management
router.use("/menu", require("../menuManagement/menuManagementRoutes"));
router.use("/notifications/", require("../notifications/notificationsRoutes"));

//organizations
router.use("/organizations", require("../organizations/organizationRoutes.js"));
router.use("/organizations-analytics", require("../../admin/organizations/analytics/analyticsRoutes"));
//ticketings
router.use("/ticketing", require("../ticketing/ticketingsRoutes"));


//highlights
router.use("/highlights", require("../highlights/highlightRoutes"));

//loyalty
router.use("/loyalty", require("../loyalty/loyaltyRoutes"));

//loyaltyx
router.use("/global-loyalty", require("../globalLoyalty/loyaltyRoutes"));
// reservation
router.use("/reservations", require("../reservation/reservationRoutes"));
// Void voucher (Requirement Set #39)
router.use("/vouchers", require("../../commonModules/vouchers/voucherRoutes"));
router.use("/reservation-preferences", require("../reservation/reservationPreferences/reservationPreferencesRoutes"));
router.use(
  "/reservation-types",
  require("../reservation/reservationType/reservationTypeRoutes"),
);
router.use(
  "/occasion",
  require("../reservation/occasion/occasionRoutes"),
);
router.use("/reservations-analytics", require("../reservation/reservationAnalytics/reservationAnalyticsRoutes"));
//status badges
router.use("/status-badges", require("../statusBadges/statusBadgesRoutes"));

//bundles
router.use("/bundles", require("../bundles/bundleRoutes"));

//Promo Codes
router.use("/promo-codes", require("../promoCode/promoCodeRoutes"));
// transactions
router.use("/transactions", require("../transactions/routes/unifiedTransactionsRoutes"));
// Money transactions: one row per captured payment, from the ledger (#10, #8)
router.use("/transaction-ledger", require("../../commonModules/paymentsIntegrations/ledger/transactionList/transactionListRoutes"));
router.use("/module-history", require("../../commonModules/paymentsIntegrations/ledger/moduleHistory/moduleHistoryRoutes"));
router.use("/refunds", require("../../commonModules/paymentsIntegrations/refunds/refundRoutes"));
router.use("/company-subscriptions", require("../../commonModules/subscriptions/company/companySubscriptionRoutes").adminRouter);
// thirdPParty
router.use("/third-party", require("../thirdParty/thirdPartyRoutes"));
// thirdPParty
router.use("/referrals", require("../globalLoyalty/globalReferral/globalReferralRoutes"));
// thirdPParty
router.use("/marketing", require("../marketing/marketingRoutes"));
// thirdPParty
// updates
router.use("/updates", require("../updates/updatesRoutes"));
router.use("/giveaways", require("../giveaways/giveawayRoutes"));
router.use("/qr-code", require("../qr/qrRoutes"));
router.use("/in-app-ordering", require("../inAppOrdering/inAppOrderingRoutes"));
router.use("/faqs", require("../faqs/faqsRoutes"));
router.use("/badge-categories", require("../badgeCategories/badgeCategoriesRoutes"));
router.use("/reviews", require("../reviews/reviewsRoutes"));
router.use("/support", require("../support/supportRoutes"));
router.use("/ip-threats", require("../security/ipThreatRoutes"));
router.use("/system-logs", require("../systemLogs/systemLogsRoutes"));
router.use("/feed-config", require("../feedConfig/feedConfigRoutes"));
router.use("/cache", require("../cache/cacheRoutes"));
router.use("/preset-menu", require("../presetMenu/index"));
router.use("/fiscal-documents", require("../../commonModules/fiscalDocuments/api/routes"));
// Phase B payout statements (additive — does not alter existing transaction routes)
router.use("/payout-statements", require("../payouts/payoutsRoutes"));
router.use("/payouts", require("../payouts/payoutsRoutes"));






module.exports = router;
