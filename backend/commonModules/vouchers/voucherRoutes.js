/**
 * Void voucher (Requirement Set #39): GET /lookup?code=… and POST /deduct { code, amount }.
 * Mounted for the web admin (admin, organizer, manager) and the staff app (staff with the
 * In App Ordering feature; checked per voucher in voucherDeduction.scopeOf).
 */
const express = require("express");
const auth = require("../../middlewares/authMiddleware");
const roleMiddleware = require("../../middlewares/roleMiddleware");
const createRateLimiter = require("../../helperUtils/rateLimiter");
const { sendResponse } = require("../../helperUtils/responseUtil");
const { lookupVoucher, deductVoucher } = require("./voucherDeduction");

const router = express.Router();
router.use(auth);
router.use(roleMiddleware(["admin", "organizer", "manager", "staff"]));
const limiter = createRateLimiter("Vouchers");

const fail = (res, error) =>
  sendResponse({
    res,
    statusCode: error.statusCode || 500,
    translationKey: error.statusCode ? error.message : "internal_server_error",
    data: error.data || null,
  });

router.get("/lookup", limiter, async (req, res) => {
  try {
    const data = await lookupVoucher({ code: req.query.code, user: req.user });
    return sendResponse({ res, statusCode: 200, translationKey: "voucher_found", data });
  } catch (error) {
    if (!error.statusCode) console.error("[voucher] lookup:", error);
    return fail(res, error);
  }
});

router.post("/deduct", limiter, async (req, res) => {
  try {
    const via = req.baseUrl.includes("/app/staff") ? "mobile_staff_app" : "web_admin_app";
    const data = await deductVoucher({ code: req.body?.code, amount: req.body?.amount, user: req.user, via });
    return sendResponse({ res, statusCode: 200, translationKey: "voucher_deducted", data });
  } catch (error) {
    if (!error.statusCode) console.error("[voucher] deduct:", error);
    return fail(res, error);
  }
});

module.exports = router;
