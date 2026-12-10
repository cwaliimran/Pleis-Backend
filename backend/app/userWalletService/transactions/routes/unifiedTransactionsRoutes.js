// routes/unifiedTransactionsRoutes.js
const express = require("express");
const {
  // createTransaction,
  getTransactions,
  getWalletHistory,
  getTransactionDetails,
} = require("../controllers/unifiedTransactionsController");
const createRateLimiter = require("../../../../helperUtils/rateLimiter");
const auth = require("../../../../middlewares/authMiddleware");

const router = express.Router();
router.use(auth);

const rl = createRateLimiter("UnifiedTransactions");
const rlDetails = createRateLimiter("UnifiedTransactions/:id");

// // Create a transaction (allowed roles: admin, organizer, staff, manager, user)
// router.post("/", roleMiddleware(["admin", "organizer", "staff", "manager", "user"]), createTransaction);

// List with pagination
router.get("/", rl, getTransactions);

// Wallet > Transaction history: payments, refunds and points (before /:id)
router.get("/history", rl, getWalletHistory);

// Get details
router.get("/:id", rlDetails, getTransactionDetails);


module.exports = router;
