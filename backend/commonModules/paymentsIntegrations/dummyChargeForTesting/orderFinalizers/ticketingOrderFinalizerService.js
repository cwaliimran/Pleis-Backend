const mongoose = require("mongoose");
const { TicketingOrders } = require("@TicketingOrdersModel");
const { TicketingBookings } = require("@TicketingBookingsModel");
const { UserReservations } = require("@UserReservationsModel");
const MenuOrders = require("@OrdersModel");
const { calculatePointsRepo } = require("../../../../app/loyalty/calculatePointsEarning/pointsEarningsRepository");
const { createTransactionService } = require("../../../../app/userWalletService/transactions/services/unifiedTransactionsService");
const { handleLoyaltyEarningConsequences } = require("./handleLoyaltyEarningConsequences");
const { sendEventNotification } = require("../../../../controllers/notificationHelper/eventNotificationService");
const { sendMenuOrderNotification } = require("../../../../controllers/notificationHelper/menuOrderNotificationService");
const { sendReservationNotification } = require("../../../../controllers/notificationHelper/reservationNotificationService");
const { fireAndForget } = require("../../../../helperUtils/responseUtil");
const { syncMonriTransactionStatus } = require("../../monri/monriRepository");
const { findAppUserByIdWithProjectionService } = require("../../../../app/usersManagement/usersService");
const { ticketFailedEmailTemplate } = require("../../../../helperUtils/emailTemplates/ticketingEmailTemplates");
const { sendEmailViaMailgun } = require("../../../../helperUtils/emailUtil");
const triggerBadgeEngine = require("@triggerGlobalStreak");
const { emitMenuOrderPaymentSockets } = require("@socketIo/orders/orderSocketEmitter");
const {
  recordPaidCaptureLedger,
} = require("../../ledger/ledgerWriter");
const {
  maybeEnqueueTicketingDocuments,
} = require("../../../fiscalDocuments/fiscalTiming");

/**
 * Ticketing Order Finalizer
 * - Source of truth: TicketingOrders
 * - Idempotent
 * - Transaction-safe
 */
const ticketingOrderFinalizerService = async ({ orderId, result }) => {
  const session = await mongoose.startSession();
  let committed = false;
  let order = null;
  let menuOrder = null;
  let userReservation = null;
  let companyPoints = null;
  let globalPoints = null;

  try {
    session.startTransaction();

    // ⛔ Ignore "pending" gateway status
    if (result.status === "pending") {
      await session.commitTransaction();
      return;
    }

    // =====================================================
    // 🔐 ATOMIC IDEMPOTENT STATE TRANSITION (CRITICAL FIX)
    // =====================================================
    order = await TicketingOrders.findOneAndUpdate(
      {
        _id: orderId,
        status: "pendingPayment", // ensures only one webhook wins
      },
      {
        $set: {
          status: result.status === "paid" ? "paid" : "cancelled",
          "paymentDetails.paymentStatus": result.status,
          "paymentDetails.transactionId": result.transactionId || null,
          // The method Monri used (Google Pay was stored as card before, Q&A #19).
          ...(result.status === "paid" && result.paymentMethod && {
            "paymentDetails.paymentMethod": result.paymentMethod,
          }),
        },
      },
      {
        new: true,
        session,
      }
    );

    // If null → already processed by another webhook, or the order was closed
    // (expired / cancelled) before Monri captured it.
    if (!order) {
      // Late capture (Monri v1.9 §6.4): money captured on a closed ticket order.
      // Record it, never issue tickets, and refund it in full after commit.
      let lateCapture = false;
      if (result.status === "paid") {
        const closed = await TicketingOrders.findOneAndUpdate(
          {
            _id: orderId,
            status: "cancelled",
            "paymentDetails.paymentStatus": { $nin: ["paid", "refunded"] },
          },
          {
            $set: {
              "paymentDetails.paymentStatus": "paid",
              "paymentDetails.transactionId": result.transactionId || null,
              ...(result.paymentMethod && { "paymentDetails.paymentMethod": result.paymentMethod }),
            },
          },
          { new: true, session },
        );
        lateCapture = Boolean(closed);
        if (closed) order = closed;
      }
      await session.commitTransaction();
      if (lateCapture) {
        console.error(`[late_capture] ticket order ${orderId} was closed when Monri captured it — refunding`);
        await syncMonriTransactionStatus(orderId, "paid", {
          ...(result.transactionId && { monriTransactionId: String(result.transactionId) }),
        }).catch((err) => console.error("[monri-sync] ticket late capture:", err.message));
        const { refundLateCapture } = require("../../refunds/lateCapture");
        fireAndForget(
          refundLateCapture({
            module: "TICKETING",
            orderId,
            transactionId: result.transactionId || null,
            paymentMethod: result.paymentMethod,
            ledger: {
              organization: order.organization,
              companyOrganizer: order.companyOrganizer,
              user: order.user,
              amount: order.orderPricing?.total,
            },
          }),
          "TICKET_LATE_CAPTURE_REFUND",
        );
      }
      return;
    }

    await syncMonriTransactionStatus(
      orderId,
      result.status === "paid" ? "paid" : "failed",
      result.transactionId ? { monriTransactionId: String(result.transactionId) } : {},
    ).catch((err) => console.error("[monri-sync] ticketing:", err.message));

    // Fetch related reservation
    userReservation = await UserReservations
      .findOne({ ticketingOrderRef: orderId })
      .populate("preOrderMenuItemsOrder")
      .session(session);

    menuOrder = userReservation?.preOrderMenuItemsOrder || null;

    // =====================================================
    // ✅ PAYMENT SUCCESS
    // =====================================================
    if (result.status === "paid") {
      await TicketingBookings.updateMany(
        { order: orderId },
        { $set: { status: "valid" } },
        { session }
      );

      if (userReservation) {
        await UserReservations.updateOne(
          { _id: userReservation._id },
          {
            $set: {
              status: "confirmed",
              "paymentDetails.paymentStatus": "paid",
              "paymentDetails.transactionId": result.transactionId,
              paidAt: new Date(),
            },
          },
          { session }
        );
      }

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
          { session }
        );
      }

      // 🎯 Calculate loyalty points
      const pointsCalculation = await calculatePointsRepo(
        order.user,
        order.companyOrganizer,
        order.orderPricing.total
      );

      globalPoints = {
        base: pointsCalculation.global.earnedPoints,
        multiplier: pointsCalculation.global.globalMultiplier || 1,
        total: pointsCalculation.global.earnedPoints,
        pointsPerEuro: pointsCalculation.global.pointsPerEuro,
      };

      companyPoints = {
        base: pointsCalculation.organizer.earnedPoints,
        multiplier: pointsCalculation.organizer.organizerMultiplier || 1,
        total: pointsCalculation.organizer.earnedPoints,
        pointsPerEuro: pointsCalculation.organizer.pointsPerEuro,
      };

      const trxData = {
        user: order.user,
        companyOrganizer: order.companyOrganizer,
        organization: order.organization,
        companyPoints,
        globalPoints,
        allowNegative: false,
        type: "earn",
        description: "Booked tickets.",
        entityId: order._id,
        domainType: "ticketingorders",
      };

      const trx = await createTransactionService(trxData, session);

      if (!trx.success) {
        console.error("[TICKETING] Transaction creation failed:", trx);
        throw new Error(trx.message || "wallet_update_failed");
      }

      // Success: tickets marked valid. Documents are queued after commit.
    }

    // =====================================================
    // ❌ PAYMENT FAILED
    // =====================================================
    if (result.status === "failed") {

      await TicketingBookings.updateMany(
        { order: orderId },
        { $set: { status: "cancelled" } },
        { session }
      );

      if (userReservation) {
        await UserReservations.updateOne(
          { _id: userReservation._id },
          {
            $set: {
              status: "cancelled",
              "paymentDetails.paymentStatus": "failed",
            },
          },
          { session }
        );
      }

      if (menuOrder) {
        await MenuOrders.updateOne(
          { _id: menuOrder._id },
          {
            $set: {
              status: "cancelled",
              paymentStatus: "failed",
            },
          },
          { session }
        );
      }

      try {

        const userDetails =
          await findAppUserByIdWithProjectionService(
            order.user,
            { email: 1, username: 1 }
          );

        const bookings = await TicketingBookings
          .find({ order: order._id })
          .lean();

        // Extract eventId from snapshot
        const eventId = bookings?.[0]?.ticket?.snapshot?.event;

        let eventTitle = "Event";

        if (eventId) {
          const event = await mongoose
            .model("Event")
            .findById(eventId)
            .select("basicInfo.title")
            .lean();

          eventTitle = event?.basicInfo?.title || "Event";
        }

        const html = ticketFailedEmailTemplate({
          userName: userDetails?.username || "User",
          eventTitle,
          orderPricing: order.orderPricing,
        });


        const email = userDetails?.email;
        if (!email) {
          console.warn("[EMAIL] Ticket failed: no recipient email");
        } else {
          await sendEmailViaMailgun(
            email,
            "Ticket payment failed",
            html
          );
        }

      } catch (err) {
        console.error("[EMAIL] Ticket failed email error:", err);
      }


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
  // =====================================================
  // 🚀 POST-COMMIT SIDE EFFECTS (OUTSIDE TRANSACTION)
  // =====================================================
  if (committed && order) {
    /**
     * 📡 Pre-order menu sockets first so kitchen/user UI updates
     */
    if (menuOrder?._id) {
      const freshMenuOrder = await MenuOrders.findById(menuOrder._id);
      emitMenuOrderPaymentSockets(freshMenuOrder || menuOrder, result.status);
    }

    if (result.status === "paid") {
      fireAndForget(
        recordPaidCaptureLedger({
          orderId: order._id,
          orderType: "ticketingbookings",
          module: "TICKETING",
          organization: order.organization,
          companyOrganizer: order.companyOrganizer,
          user: order.user,
          amount: order.orderPricing?.total,
          paymentStatus: "paid",
          paymentMethod: result.paymentMethod || order.paymentDetails?.paymentMethod || undefined,
          providerTransactionId: result.transactionId,
        }),
        "LEDGER_TICKETING_CAPTURE",
      );
      // Payment confirmation + both Billko invoices at payment (Billko v3.5 §1.3).
      maybeEnqueueTicketingDocuments(order);
    }

    if (order.orderPricing?.total && order.orderPricing.total > 0) {
      fireAndForget(
        triggerBadgeEngine(order.user, {
          category: "singlePurchase",
          amount: order.orderPricing.total,
        }),
        "TRIGGER_BADGE_ENGINE"
      );
    }

    /**
     * =====================================================
     * 🎯 Loyalty Side Effects (Non-blocking)
     * =====================================================
     */
    if (result.status === "paid") {
      try {
        handleLoyaltyEarningConsequences({
          userId: order.user,
          companyOrganizer: order.companyOrganizer,
          companyPoints,
          globalPoints,
          menuOrder,
          source: { domainType: "ticketingorders", entityId: order._id },
        });
      } catch (err) {
        console.error("[LOYALTY] Side effect failed:", err);
      }
    }


    /**
     * =====================================================
     * 🔔 Event Notifications (Fire & Forget)
     * =====================================================
     */

    // Only if this order is linked to an event
    if (order.event) {

      // PAYMENT SUCCESS
      if (order.status === "paid") {
        fireAndForget(
          sendEventNotification({
            eventId: order.event,
            action: "TICKET_CONFIRMED",
            userIds: [order.user],
            context: {
              ticketsPurchased: order.ticketsPurchased,
            },
          }),
          "TICKET_CONFIRMED_NOTIFICATION"
        );
      }

      // PAYMENT FAILED / CANCELLED
      if (order.status === "cancelled") {
        fireAndForget(
          sendEventNotification({
            eventId: order.event,
            action: "TICKET_CANCELLED",
            userIds: [order.user],
          }),
          "TICKET_CANCELLED_NOTIFICATION"
        );
      }
    }


    /**
    * =====================================================
    * 🟢 Reservation Notifications
    * =====================================================
    */
    if (userReservation) {

      if (result.status === "paid") {
        fireAndForget(
          sendReservationNotification({
            reservationId: userReservation._id,
            action: "RESERVATION_CONFIRMED",
          }),
          "RESERVATION_CONFIRMED_NOTIFICATION"
        );
      }

      if (result.status === "failed") {
        fireAndForget(
          sendReservationNotification({
            reservationId: userReservation._id,
            action: "RESERVATION_CANCELLED",
          }),
          "RESERVATION_CANCELLED_NOTIFICATION"
        );
      }
    }




    /**
  * =====================================================
  * 🟡 Menu Order Notifications
  * =====================================================
  */
    if (menuOrder) {

      if (result.status === "paid") {
        fireAndForget(
          sendMenuOrderNotification({
            orderId: menuOrder._id,
            action: "MENU_ORDER_CONFIRMED",
          }),
          "MENU_ORDER_CONFIRMED_NOTIFICATION"
        );
      }

      if (result.status === "failed") {
        fireAndForget(
          sendMenuOrderNotification({
            orderId: menuOrder._id,
            action: "MENU_ORDER_CANCELLED",
          }),
          "MENU_ORDER_CANCELLED_NOTIFICATION"
        );
      }
    }


  }


};


module.exports = { ticketingOrderFinalizerService };
