const express = require("express");
const {
  redirectToMonriWebPay,
  redirectToMonriWalletPay,
  handleSuccess,
  handleCancel,
  createClientSecret,
  createWebPaySession,
  refundPayment,
  getPaymentStatus,
  handleWebReturn,
  handleWebCancel,
} = require("./monriController");
const auth = require("../../../middlewares/authMiddleware");

const router = express.Router();
//webpay
router.get("/web-pay-session", auth, createWebPaySession);
// Back button left the WebView without success/cancel redirect: ask Monri now.
router.get("/status/:orderNumber", auth, getPaymentStatus);

router.get("/redirect", redirectToMonriWebPay);
router.get("/wallet-pay", redirectToMonriWalletPay);
router.post("/payment-intent", createClientSecret);


// Monri browser redirect (GET) + merchant callback / form POST
router.post("/success", handleSuccess);
router.get("/success", handleSuccess);

router.post("/cancel", handleCancel);
router.get("/cancel", handleCancel);

// Web payments (admin panel: company subscription): check, then back to the admin panel.
router.get("/web-return", handleWebReturn);
router.post("/web-return", handleWebReturn);
router.get("/web-cancel", handleWebCancel);
router.post("/web-cancel", handleWebCancel);

router.post("/refund", auth, refundPayment);

module.exports = router;
