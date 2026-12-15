const mongoose = require("mongoose");
const MenuOrders = require("@OrdersModel");
const { calculatePointsRepo } = require("../../../../app/loyalty/calculatePointsEarning/pointsEarningsRepository");
const {
  createTransactionService,
} = require("../../../../app/userWalletService/transactions/services/unifiedTransactionsService");

const {
  emitNewOrder,
  emitMenuOrderPaymentSockets,
} = require("@socketIo/orders/orderSocketEmitter");
const {
  menuItemOrderFormatter,
} = require("../../../../app/menuItemsAndOrdering/orders/formatter/menuItemOrderFormatter");
const { findAppUserByIdWithProjectionService } = require("../../../../app/usersManagement/usersService");
const {
  sendMenuOrderNotification,
} = require("../../../../controllers/notificationHelper/menuOrderNotificationService");
const { fireAndForget } = require("../../../../helperUtils/responseUtil");
const { syncMonriTransactionStatus } = require("../../monri/monriRepository");

const { handleLoyaltyEarningConsequences } = require("./handleLoyaltyEarningConsequences");
const triggerBadgeEngine = require("@triggerGlobalStreak");
const {
  recordPaidCaptureLedger,
} = require("../../ledger/ledgerWriter");
const {
  maybeEnqueueOrderingConfirmation,
} = require("../../../fiscalDocuments/fiscalTiming");
const { hasMenuOrderBaseEarn } = require("./menuOrderLoyalty");

const menuOrderFinalizerService = async ({ menuOrderId, result }) => {
  const session = await mongoose.startSession();

  let committed = false;
  let menuOrder = null;
  let companyOrganizer = null;
  let companyPoints = null;
  let globalPoints = null;
  let loyaltyOnlyFulfillment = false;
  let expiredBeforeDecline = false;
  // A declined Monri attempt: the order itself is left exactly as it was.
  let declinedAttemptOnly = false;
  let closedOnPaid = false;
  let lateCapture = false;

  try {
    session.startTransaction();

    if (result.status === "pending") {
      await session.commitTransaction();
      return;
    }

    /* ==========================
       1️⃣ Load Menu Order
    ========================== */

    menuOrder = await MenuOrders.findById(menuOrderId)
      .populate({
        path: "organization",
        select: "creator",
      })
      .session(session);

    if (!menuOrder) {
      throw new Error("menu_order_not_found");
    }

    companyOrganizer = menuOrder.organization?.creator;

    /* ==========================
       ✅ PAYMENT SUCCESS
    ========================== */
    const closedOrder = ["expired", "cancelled", "rejected"].includes(menuOrder.status);
    if (result.status === "paid" && (closedOrder || menuOrder.paymentStatus === "refunded")) {
      // Late capture (Monri v1.4 §3.3, §6.4): the money arrived after the order
      // was closed. Record it, never fulfil it (no NEW_ORDER, points, staff
      // alert or confirmation) and refund it in full after commit.
      closedOnPaid = true;
      if (["pending", "failed"].includes(menuOrder.paymentStatus)) {
        menuOrder.paymentStatus = "paid";
        menuOrder.paidAt = new Date();
        menuOrder.transactionId = result.transactionId || null;
        await menuOrder.save({ session });
        await syncMonriTransactionStatus(menuOrderId, "paid", {
          ...(result.transactionId && { monriTransactionId: String(result.transactionId) }),
        }).catch((err) => console.error("[monri-sync] late capture:", err.message));
        lateCapture = true;
      }
    } else if (result.status === "paid") {
      const alreadyPaid = menuOrder.paymentStatus === "paid";
      const alreadyEarned = await hasMenuOrderBaseEarn(menuOrderId, session);

      if (alreadyPaid && alreadyEarned) {
        await session.commitTransaction();
        return;
      }

      loyaltyOnlyFulfillment = alreadyPaid && !alreadyEarned;

      if (!alreadyPaid) {
        // Payment only unlocks payment-gated fulfilment. Never regress later states.
        // pending / pendingPayment → confirmed (pay-now / hideUntilPaid)
        // confirmed | ready | sent | delivered | completed | preorder → leave as-is
        // cancelled | rejected | expired → leave as-is (terminal)
        if (
          menuOrder.status === "pending" ||
          menuOrder.status === "pendingPayment"
        ) {
          menuOrder.status = "confirmed";
        }
        menuOrder.paymentStatus = "paid";
        menuOrder.paidAt = new Date();
        menuOrder.transactionId = result.transactionId || null;
        menuOrder.hideUntilPaid = false;

        await menuOrder.save({ session });
        await syncMonriTransactionStatus(menuOrderId, "paid", {
          ...(result.transactionId && { monriTransactionId: String(result.transactionId) }),
        }).catch((err) => console.error("[monri-sync] menu paid:", err.message));
      }

      const totalPrice = menuOrder.totalPrice || 0;

      if (!alreadyEarned && totalPrice > 0) {
        try {
          const pointsCalculation = await calculatePointsRepo(menuOrder.user, companyOrganizer, totalPrice);

          companyPoints = {
            base: pointsCalculation.organizer.earnedPoints,
            multiplier: pointsCalculation.organizer.organizerMultiplier || 1,
            total: pointsCalculation.organizer.earnedPoints,
            pointsPerEuro: pointsCalculation.organizer.pointsPerEuro,
          };

          globalPoints = {
            base: pointsCalculation.global.earnedPoints,
            multiplier: pointsCalculation.global.globalMultiplier || 1,
            total: pointsCalculation.global.earnedPoints,
            pointsPerEuro: pointsCalculation.global.pointsPerEuro,
          };

          const trx = await createTransactionService(
            {
              user: menuOrder.user,
              companyOrganizer,
              organization: menuOrder.organization._id,
              companyPoints,
              globalPoints,
              allowNegative: false,
              type: "earn",
              description: "Menu order payment",
              entityId: menuOrder._id,
              domainType: "menuorders",
            },
            session,
          );

          if (!trx.success) {
            console.error("[LOYALTY] Menu points failed, continuing paid fulfill:", trx.message);
          }
        } catch (loyaltyErr) {
          console.error("[LOYALTY] Menu points threw, continuing paid fulfill:", loyaltyErr);
        }
      }
    }

    /* ==========================
       ❌ PAYMENT FAILED
    ========================== */
    if (result.status === "failed" && menuOrder.status === "expired") {
      // Already closed by the unpaid-order job (voucher released, hidden from
      // staff). A late decline changes nothing.
      expiredBeforeDecline = true;
    } else if (result.status === "failed") {
      // Monri v1.4 §3.1: a decline fails the payment ATTEMPT, not the order —
      // "nothing is generated; the payer can retry". The order keeps its
      // status and stays unpaid (a delivered pay-later order stays Waiting for
      // payment), so the guest can pay again. An unpaid pay-now order that is
      // never paid is closed by the unpaid-order job when its lock expires,
      // which also gives back the voucher it drew.
      declinedAttemptOnly = true;
      await syncMonriTransactionStatus(menuOrderId, "failed").catch((err) =>
        console.error("[monri-sync] menu failed:", err.message),
      );
    }

    await session.commitTransaction();
    committed = true;
  } catch (err) {
    if (session.inTransaction()) {
      await session.abortTransaction();
    }
    throw err;
  } finally {
    session.endSession();
  }

  /* =====================================================
   🚀 POST-COMMIT SIDE EFFECTS (OUTSIDE TRANSACTION)
===================================================== */
  if (committed && lateCapture) {
    console.error(
      `[late_capture] menu order ${menuOrderId} was ${menuOrder.status} when Monri captured it — refunding`,
    );
    const { refundPaidMenuOrder } = require("../../../menuItemsAndOrders/orderRefundService");
    fireAndForget(
      refundPaidMenuOrder({ orderId: menuOrderId, reasonCode: "late_capture" }),
      "MENU_ORDER_LATE_CAPTURE_REFUND",
    );
  }

  // A decline changed nothing on the order: no socket, no notification, no badge.
  if (committed && menuOrder && !expiredBeforeDecline && !closedOnPaid && !declinedAttemptOnly) {
    /**
     * 📡 Sockets first so UI updates even if FCM/email later fails.
     * ORDER_UPDATE is immediate; NEW_ORDER follows with formatted user payload.
     */
    if (!loyaltyOnlyFulfillment) {
      emitMenuOrderPaymentSockets(menuOrder, result.status, { includeNewOrder: false });
    }
    if (result.status === "paid" && !loyaltyOnlyFulfillment) {
      findAppUserByIdWithProjectionService(menuOrder.user, {
        profileIcon: 1,
        firstName: 1,
        lastName: 1,
        email: 1,
        username: 1,
        timezone: 1,
      })
        .then((userDetails) => {
          let formattedOrder = menuItemOrderFormatter(menuOrder, userDetails.timezone);

          formattedOrder.user = userDetails;
          formattedOrder.organization =
            menuOrder.organization?._id || menuOrder.organization;

          emitNewOrder(menuOrder, formattedOrder);

          // Card/Apple Pay orders reach the board only now — tell the staff
          // the same way as a cash order (staff app push, opens the order).
          const { notifyStaffNewOrder } = require("../../../../app/menuItemsAndOrdering/orders/notifyStaffNewOrder");
          fireAndForget(
            notifyStaffNewOrder({ order: menuOrder, formattedOrder, sender: menuOrder.user }),
            "STAFF_NEW_ORDER_NOTIFICATION",
          );
        })
        .catch((err) => console.error("Order emit failed:", err));
    }

    // Ledger row of the paid order (idempotent on the order). A voucher-covered
    // order is marked paid at placeOrder, so it reaches here on the loyalty-only
    // path: it still gets its row, payment method voucher (Q&A-4 #5).
    const recordOrderingLedger = () => {
      const voucherPaid = Number(menuOrder.priceBreakdown?.voucherDiscount || 0);
      const ledgerAmount =
        Number(menuOrder.totalPrice || 0) +
        (Number.isFinite(voucherPaid) ? voucherPaid : 0);
      fireAndForget(
        recordPaidCaptureLedger({
          orderId: menuOrder._id,
          orderType: "menuorders",
          module: "ORDERING",
          organization: menuOrder.organization?._id || menuOrder.organization,
          companyOrganizer,
          user: menuOrder.user,
          amount: ledgerAmount,
          tipAmount: menuOrder.priceBreakdown?.tip || 0,
          paymentStatus: "paid",
          paymentMethod:
            voucherPaid > 0 && !(Number(menuOrder.totalPrice) > 0)
              ? "voucher"
              : menuOrder.paymentMethod,
          providerTransactionId: result.transactionId || menuOrder.transactionId,
        }),
        "LEDGER_ORDERING_CAPTURE",
      );
    };

    if (result.status === "paid" && !loyaltyOnlyFulfillment) {
      maybeEnqueueOrderingConfirmation(menuOrder);
      recordOrderingLedger();
    } else if (
      result.status === "paid" &&
      loyaltyOnlyFulfillment &&
      Number(menuOrder.priceBreakdown?.voucherDiscount || 0) > 0
    ) {
      // Already marked paid at placeOrder (voucher settlement) — still issue PC.
      maybeEnqueueOrderingConfirmation(menuOrder);
      recordOrderingLedger();
    }
    if (menuOrder.totalPrice && menuOrder.totalPrice > 0) {
      fireAndForget(
        triggerBadgeEngine(menuOrder.user, {
          category: "singlePurchase",
          amount: menuOrder.totalPrice,
        }),
        "TRIGGER_BADGE_ENGINE",
      );
    }

    if (result.status === "paid") {
      try {
        handleLoyaltyEarningConsequences({
          userId: menuOrder.user,
          companyOrganizer,
          companyPoints,
          globalPoints,
          menuOrder,
          source: { domainType: "menuorders", entityId: menuOrder._id },
        });
      } catch (err) {
        console.error("[LOYALTY] Menu side effect failed:", err);
      }
    }

    if (result.status === "paid" && !loyaltyOnlyFulfillment) {
      fireAndForget(
        sendMenuOrderNotification({
          orderId: menuOrder._id,
          action: "MENU_ORDER_PAID",
        }),
        "MENU_ORDER_PAID_NOTIFICATION",
      );
    }

    if (result.status === "failed" && !loyaltyOnlyFulfillment) {
      fireAndForget(
        sendMenuOrderNotification({
          orderId: menuOrder._id,
          action: "MENU_ORDER_CANCELLED",
        }),
        "MENU_ORDER_CANCELLED_NOTIFICATION",
      );
    }
  }
};

module.exports = { menuOrderFinalizerService };
