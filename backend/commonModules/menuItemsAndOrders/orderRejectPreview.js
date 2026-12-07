/**
 * GET …/in-app-ordering/ordermanagement/:id/reject-preview (plan 02-refunds §2.4):
 * what rejecting or cancelling a paid order means in money, for the confirm
 * dialog: "Reject this paid order? The guest gets €40.00 back. You pay the
 * processing fees of €1.20." The amounts come from the refund engine with
 * order_rejected_after_capture (cause organizer), as the reject itself uses.
 */
const mongoose = require("mongoose");
const { sendResponse } = require("@utils/responseUtil");
const { orderScopeCheck } = require("./orderScope");
const { isRefundableThroughPleis } = require("./orderRefundService");

async function rejectPreviewHandler(req, res) {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return sendResponse({ res, statusCode: 400, translationKey: "invalid_id" });
    }
    const MenuOrders = require("@OrdersModel");
    const order = await MenuOrders.findById(req.params.id)
      .select("organization paymentStatus paymentMethod priceBreakdown status refund")
      .lean();
    if (!order) return sendResponse({ res, statusCode: 404, translationKey: "order_not_found" });
    try {
      await orderScopeCheck(req)(order);
    } catch {
      return sendResponse({ res, statusCode: 404, translationKey: "order_not_found" });
    }

    const data = { applies: false, paid: order.paymentStatus === "paid" };
    if (isRefundableThroughPleis(order) && process.env.REFUNDS_V19_ENABLED === "true") {
      data.applies = true;
      try {
        const { previewRefund } = require("../paymentsIntegrations/refunds/refundEngine");
        const p = await previewRefund({
          module: "ORDERING",
          orderId: order._id,
          mode: "full",
          reasonCode: "order_rejected_after_capture",
          actor: { role: "system" },
          source: "order_reject",
        });
        Object.assign(data, {
          guestGetsCents: p.amounts.guestGetsCents,
          voucherReleasedCents: p.amounts.voucherReleasedCents,
          processingFeesCents: p.amounts.organizerCostCents,
          paymentMethod: p.original.paymentMethod,
          cardBrand: p.original.cardBrand,
          cardLast4: p.original.cardLast4,
          refused: p.refused,
        });
      } catch (err) {
        data.refused = { code: err.code || err.message, details: err.details || {} };
      }
    }
    return sendResponse({ res, statusCode: 200, translationKey: "success", data });
  } catch (error) {
    console.error("[order-reject-preview]", error);
    return sendResponse({ res, statusCode: 500, translationKey: "something_went_wrong" });
  }
}

module.exports = { rejectPreviewHandler };
