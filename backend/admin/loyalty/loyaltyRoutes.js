 // loyaltyRoutes.js
const express = require("express");
const router = express.Router();

// #18 module gating: without Loyalty in the Company's plan, existing loyalty data stays
// readable and editable, but nothing new is created (rewards, challenges, promotions,
// collaborations, referral programme) and no points are gifted.
const { requireModule } = require("../../commonModules/subscriptions/company/moduleAccess");
// The sub-routers authenticate themselves, so the gate runs auth first to know the Company.
const auth = require("../../middlewares/authMiddleware");
const CREATE_PATHS = /^\/(challenges|promotions|rewards|club-collaborations|referral|club-members\/gift-points)\/?$/;
const requireLoyalty = requireModule("loyalty");
router.use((req, res, next) => {
  if (req.method !== "POST" || !CREATE_PATHS.test(req.path)) return next();
  return auth(req, res, () => requireLoyalty(req, res, next));
});

// Import individual route modules
// TODO enable when settings are ready
router.use("/dashboard", require("../loyalty/dashboard/dashboardsRoutes"));
router.use("/listings", require("../loyalty/listings/listingsRoutes"));
router.use("/challenges", require("../loyalty/challenges/challengesRoutes"));
router.use("/promotions", require("../loyalty/promotions/promotionsRoutes"));
router.use("/rewards", require("../loyalty/rewards/rewardsRoutes"));
router.use("/club-collaborations", require("../loyalty/clubCollaborations/clubCollaborationsRoutes"));

router.use("/streaks", require("../loyalty/streaks/streaksRoutes"));
//users streaks
router.use("/users-streaks", require("../loyalty/usersStreaks/usersStreaksRoutes"));
router.use("/club-members", require("../loyalty/clubMembers/clubMembersRoutes"));
router.use("/club-members-analytics", require("../loyalty/analytics/analyticsRoutes"));
router.use("/points-calculator", require("./clubMembers/loyaltyPointsCalculatorRoutes"));
router.use("/referral", require("../loyalty/referral/loyaltyReferralRoutes"));
router.use("/referral-analytics", require("./referralAnalytics/referralAnalyticsRoutes"));
module.exports = router;