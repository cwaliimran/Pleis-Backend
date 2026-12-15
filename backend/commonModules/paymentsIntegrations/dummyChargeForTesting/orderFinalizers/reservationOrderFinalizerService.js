const mongoose = require("mongoose");
const { UserReservations } = require("@UserReservationsModel");
const MenuOrders = require("@OrdersModel");
const { calculatePointsRepo } = require("../../../../app/loyalty/calculatePointsEarning/pointsEarningsRepository");
const {
  createTransactionService,
} = require("../../../../app/userWalletService/transactions/services/unifiedTransactionsService");
const { handleLoyaltyEarningConsequences } = require("./handleLoyaltyEarningConsequences");
const {
  sendReservationNotification,
} = require("../../../../controllers/notificationHelper/reservationNotificationService");
const {
  sendMenuOrderNotification,
} = require("../../../../controllers/notificationHelper/menuOrderNotificationService");
const { fireAndForget } = require("../../../../helperUtils/responseUtil");
const { syncMonriTransactionStatus } = require("../../monri/monriRepository");
const { getUserReservationDetails } = require("../../../../app/reservations/reservationRepository");
const { userReservationsFormatter } = require("../../../../app/reservations/formaters/reservationFormetter");
const {
  reservationCancelledEmailTemplate,
} = require("../../../../helperUtils/emailTemplates/userReservationsTemplates");
const { sendEmailViaMailgun } = require("../../../../helperUtils/emailUtil");
const { findAppUserByIdWithProjectionService } = require("../../../../app/usersManagement/usersService");
const triggerBadgeEngine = require("@triggerGlobalStreak");
const { emitMenuOrderPaymentSockets } = require("@socketIo/orders/orderSocketEmitter");
const {
  recordPaidCaptureLedger,
} = require("../../ledger/ledgerWriter");
const {
  maybeEnqueueReservationConfirmation,
  maybeEnqueueOrderingConfirmation,
} = require("../../../fiscalDocuments/fiscalTiming");
const {
  generateVoucherCode,
} = require("../../../fiscalDocuments/confirmation/generator");
const reservationOrderFinalizerService = async ({ reservationId, result }) => {
  const session = await mongoose.startSession();

  let committed = false;
  let userReservation = null;
  let menuOrder = null;
  let companyPoints = null;
  let globalPoints = null;

  try {
    session.startTransaction();

    if (result.status === "pending") {
      await session.commitTransaction();
      return;
    }

    userReservation = await UserReservations.findById(reservationId)
      .populate("preOrderMenuItemsOrder")
      .session(session);

    if (!userReservation) {
      console.error("[reservationOrderFinalizerService] Reservation not found:", reservationId);
      throw new Error("reservation_not_found");
    }

    menuOrder = userReservation.preOrderMenuItemsOrder;

    // Late capture (Monri v1.9 §6.4): the reservation was closed (payment hold
    // expired, cancelled, rejected) before Monri captured. Record the payment,
    // never confirm it or issue a voucher, and refund it in full after commit.
    if (
      result.status === "paid" &&
      ["cancelled", "rejected"].includes(userReservation.status) &&
      !["paid", "refunded"].includes(userReservation.paymentDetails?.paymentStatus)
    ) {
      await UserReservations.updateOne(
        { _id: reservationId },
        {
          $set: {
            "paymentDetails.paymentStatus": "paid",
            "paymentDetails.transactionId": result.transactionId || null,
            ...(result.paymentMethod && { "paymentDetails.paymentMethod": result.paymentMethod }),
          },
          $push: {
            reservationChanges: {
              changedBy: null,
              action: "paymentStatusChanged",
              oldValue: userReservation.paymentDetails?.paymentStatus || "pending",
              newValue: "paid",
              reason: "Paid after the reservation was closed · refunded",
              createdAt: new Date(),
            },
          },
        },
        { session },
      );
      await session.commitTransaction();
      committed = true;
      console.error(`[late_capture] reservation ${reservationId} was ${userReservation.status} when Monri captured it — refunding`);
      await syncMonriTransactionStatus(reservationId, "paid", {
        ...(result.transactionId && { monriTransactionId: String(result.transactionId) }),
      }).catch((err) => console.error("[monri-sync] reservation late capture:", err.message));
      const { refundLateCapture } = require("../../refunds/lateCapture");
      fireAndForget(
        refundLateCapture({
          module: "RESERVATION",
          orderId: reservationId,
          transactionId: result.transactionId || null,
          paymentMethod: result.paymentMethod,
        }),
        "RESERVATION_LATE_CAPTURE_REFUND",
      );
      return;
    }

    // ==========================
    // ✅ PAYMENT SUCCESS
    // ==========================
    if (result.status === "paid") {

      // Issue spend voucher + PLS code at payment (not when ordering at the venue).
      // Reservation payment confirmation is enqueued post-commit with this voucher.
      const voucherAmount =
        userReservation?.priceBreakDown?.reservationAmount ||
        userReservation?.amount ||
        0;
      const existingCode = userReservation.voucher?.code;
      const voucherSet = {
        "voucher.discountAmount": voucherAmount,
        "voucher.usedAmount": 0,
        "voucher.status": "pending",
      };
      if (Number(voucherAmount) > 0) {
        voucherSet["voucher.code"] =
          existingCode && String(existingCode).startsWith("PLS-")
            ? existingCode
            : generateVoucherCode();
      }

      await UserReservations.updateOne(
        { _id: reservationId },
        {
          $set: {
            status: "confirmed",
            "paymentDetails.paymentStatus": "paid",
            "paymentDetails.transactionId": result.transactionId,
            // The method Monri used (Google Pay was stored as card before, Q&A #19).
            ...(result.paymentMethod && { "paymentDetails.paymentMethod": result.paymentMethod }),
            paidAt: new Date(),
            ...voucherSet,
          },
          $push: {
            reservationChanges: {
              changedBy: null,
              action: "paymentStatusChanged",
              oldValue: userReservation.paymentDetails?.paymentStatus || "pending",
              newValue: "paid",
              reason: "Payment status updated by system",
              createdAt: new Date(),
            },
          },
        },
        { session },
      );
      await syncMonriTransactionStatus(reservationId, "paid", {
        ...(result.transactionId && { monriTransactionId: String(result.transactionId) }),
      }).catch((err) => console.error("[monri-sync] reservation paid:", err.message));

      if (menuOrder) {
        await MenuOrders.updateOne(
          { _id: menuOrder._id },
          {
            $set: {
              status: "confirmed",
              paymentStatus: "paid",
              paidAt: new Date(),
              transactionId: result.transactionId,
            },
          },
          { session },
        );
      }

      const totalPrice = userReservation.amount || 0;

      let bonusPoints = userReservation?.reservationSnapshot?.bonusPoints ?? 0;
      // #18 module gating: reservation bonus points are club points — none without Loyalty.
      if (bonusPoints > 0 && !(await require("../../../../commonModules/subscriptions/company/moduleAccess").hasModule(userReservation.companyOrganizer, "loyalty"))) bonusPoints = 0;

      const pointsCalculation = await calculatePointsRepo(
        userReservation.userId,
        userReservation.companyOrganizer,
        totalPrice,
      );

      companyPoints = {
        base: pointsCalculation.organizer.earnedPoints,
        multiplier: pointsCalculation.organizer.organizerMultiplier || 1,
        total: pointsCalculation.organizer.earnedPoints + bonusPoints,
        pointsPerEuro: pointsCalculation.organizer.pointsPerEuro,
        bonusPoints,
      };

      globalPoints = {
        base: pointsCalculation.global.earnedPoints,
        multiplier: pointsCalculation.global.globalMultiplier || 1,
        total: pointsCalculation.global.earnedPoints + bonusPoints,
        pointsPerEuro: pointsCalculation.global.pointsPerEuro,
        bonusPoints,
      };

      const trx = await createTransactionService(
        {
          user: userReservation.userId,
          companyOrganizer: userReservation.companyOrganizer,
          organization: userReservation.organizationId,
          companyPoints,
          globalPoints,
          allowNegative: false,
          type: "earn",
          description: "",
          entityId: userReservation._id,
          domainType: "userreservations",
        },
        session,
      );

      if (!trx.success) {
        console.error("[reservationOrderFinalizerService] Loyalty transaction failed:", trx.message);
        throw new Error(trx.message || "failed_loyalty_update");
      }
    }

    // ==========================
    // ❌ PAYMENT FAILED
    // ==========================
    if (result.status === "failed") {

      await UserReservations.updateOne(
        { _id: reservationId },
        {
          $set: {
            status: "cancelled",
            "paymentDetails.paymentStatus": "failed",
          },
        },
        { session },
      );
      await syncMonriTransactionStatus(reservationId, "failed").catch((err) =>
        console.error("[monri-sync] reservation failed:", err.message),
      );

      if (menuOrder) {
      
        await MenuOrders.updateOne(
          { _id: menuOrder._id },
          {
            $set: {
              status: "cancelled",
              paymentStatus: "failed",
            },
          },
          { session },
        );
      }
    }

    await session.commitTransaction();

    if (result.status === "failed") {
      const reservationDetails = await getUserReservationDetails(userReservation._id);

      let userDetails = await findAppUserByIdWithProjectionService(userReservation.userId, {
        timezone: 1,
        email: 1,
        username: 1,
      });

      const formatted = userReservationsFormatter(reservationDetails, userDetails.timezone || "UTC");

      const html = reservationCancelledEmailTemplate({
        userName: formatted.userName,
        reservation: formatted,
        organizationName: formatted.organizationName,
      });

      await sendEmailViaMailgun(userDetails.email, "Reservation payment failed", html);
    }

    committed = true;

  } catch (err) {
    if (session.inTransaction()) {
    
      await session.abortTransaction();
    }
    throw err;
  } finally {
    session.endSession();

  }

  // =====================================================
  // 🚀 POST-COMMIT SIDE EFFECTS
  // =====================================================
  if (committed && userReservation) {
    /**
     * 📡 Pre-order menu sockets first so kitchen/user UI updates
     */
    if (menuOrder?._id) {
      const freshMenuOrder = await MenuOrders.findById(menuOrder._id);
      emitMenuOrderPaymentSockets(freshMenuOrder || menuOrder, result.status);
    }

    if (result.status === "paid") {
      maybeEnqueueReservationConfirmation({
        _id: userReservation._id,
        amount: userReservation.amount,
        paymentDetails: { paymentStatus: "paid" },
      });
      if (menuOrder?._id) {
        const paidMenu =
          (await MenuOrders.findById(menuOrder._id).lean()) || {
            _id: menuOrder._id,
            paymentStatus: "paid",
            totalPrice: menuOrder.totalPrice,
            priceBreakdown: menuOrder.priceBreakdown,
          };
        maybeEnqueueOrderingConfirmation(paidMenu);
      }
      fireAndForget(
        recordPaidCaptureLedger({
          orderId: userReservation._id,
          orderType: "userreservations",
          module: "RESERVATION",
          organization: userReservation.organizationId,
          companyOrganizer: userReservation.companyOrganizer,
          user: userReservation.userId,
          amount: userReservation.amount,
          paymentStatus: "paid",
          paymentMethod: result.paymentMethod || userReservation.paymentDetails?.paymentMethod || undefined,
          providerTransactionId: result.transactionId,
        }),
        "LEDGER_RESERVATION_CAPTURE",
      );
    }

    if (userReservation.amount && userReservation.amount > 0) {
      fireAndForget(
        triggerBadgeEngine(userReservation.userId, {
          category: "singlePurchase",
          amount: userReservation.amount,
        }),
        "TRIGGER_BADGE_ENGINE",
      );
    }

    /**
     * =====================================================
     * 🎯 Loyalty Side Effects (Only on Paid)
     * =====================================================
     */
    if (result.status === "paid") {
      try {
  
        handleLoyaltyEarningConsequences({
          userId: userReservation.userId,
          companyOrganizer: userReservation.companyOrganizer,
          companyPoints,
          globalPoints,
          menuOrder: menuOrder,
          source: { domainType: "userreservations", entityId: userReservation._id },
        });
      } catch (err) {
        console.error("[LOYALTY] Reservation side effect failed:", err);
      }
    }

    /**
     * =====================================================
     * 🔔 Reservation Notifications
     * =====================================================
     */
    if (result.status === "paid") {
     
      fireAndForget(
        sendReservationNotification({
          reservationId: userReservation._id,
          // D-04: Awaiting payment → Confirmed is "Deposit paid"
          action: "RESERVATION_DEPOSIT_PAID",
        }),
        "RESERVATION_DEPOSIT_PAID_NOTIFICATION",
      );
    }

    if (result.status === "failed") {

      fireAndForget(
        sendReservationNotification({
          reservationId: userReservation._id,
          action: "RESERVATION_CANCELLED",
        }),
        "RESERVATION_CANCELLED_NOTIFICATION",
      );
    }

    /**
     * =====================================================
     * 🟡 If Reservation Has Pre-Order Menu
     * =====================================================
     */
    if (menuOrder) {
      if (result.status === "paid") {

        fireAndForget(
          sendMenuOrderNotification({
            orderId: menuOrder._id,
            action: "MENU_ORDER_CONFIRMED",
          }),
          "RESERVATION_MENU_CONFIRMED_NOTIFICATION",
        );
      }

      if (result.status === "failed") {
       
        fireAndForget(
          sendMenuOrderNotification({
            orderId: menuOrder._id,
            action: "MENU_ORDER_CANCELLED",
          }),
          "RESERVATION_MENU_CANCELLED_NOTIFICATION",
        );
      }
    }
  }
};

module.exports = { reservationOrderFinalizerService };
