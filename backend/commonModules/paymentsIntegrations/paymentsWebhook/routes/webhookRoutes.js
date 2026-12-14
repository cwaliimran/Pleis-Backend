const express = require("express");
const router = express.Router();

const { monriWebhookController, getOrdersTransactions, getOrdersTransactionDetails,getTransactionStats } =
  require("../controllers/monriWebhookController");
const auth = require("../../../../middlewares/authMiddleware");
const {
  mailgunDeliveryWebhook,
} = require("../../../fiscalDocuments/api/mailgunWebhook");

const { monriCallback } = require("../../monri/monriCallbackController");

// Guest app reports a payment (user token); "paid" is accepted only after a server-side Monri status check.
router.post("/payments/monri", auth, express.json({ type: "*/*" }), monriWebhookController);
// Monri merchant callback (Callback URL in the Monri merchant profile). No user token:
// authenticated by the WP3-callback digest over the raw body. express.raw only runs
// when the global JSON parser did not (non-JSON content type).
router.post("/monri/callback", express.raw({ type: () => true, limit: "1mb" }), monriCallback);
router.use("/billko", require("../../billko/billkoRoutes"));
router.post(
  "/mailgun/delivery",
  express.json({ type: "*/*" }),
  express.urlencoded({ extended: true }),
  mailgunDeliveryWebhook,
);

//get all transactions
router.get("/orders-transactions", auth, getOrdersTransactions)
router.get("/orders-transactions/analytics", auth, getTransactionStats)
router.get("/orders-transactions/:id", auth, getOrdersTransactionDetails)

module.exports = router;
