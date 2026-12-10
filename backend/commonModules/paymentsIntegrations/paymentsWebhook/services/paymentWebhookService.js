const webhookRepository = require("../repositories/webhookRepository");
const { Types, default: mongoose } = require("mongoose");

const { ticketingOrderFinalizerService } = require("../../dummyChargeForTesting/orderFinalizers/ticketingOrderFinalizerService");
const { ticketingTransferFinalizerService } = require("../../dummyChargeForTesting/orderFinalizers/ticketingTransferFinalizerService");
const { reservationOrderFinalizerService } = require("../../dummyChargeForTesting/orderFinalizers/reservationOrderFinalizerService");
const { menuOrderFinalizerService } = require("../../dummyChargeForTesting/orderFinalizers/menuOrderFinalizerService");
const { subscriptionPaymentFinalizerService } = require("../../dummyChargeForTesting/orderFinalizers/subscriptionPaymentFinalizerService");
const { generateMeta, convertTimezoneToUtc, fireAndForget } = require("../../../../helperUtils/responseUtil");
const { enqueueFiscalDocument } = require("../../../../bullmq/queues");
const { DASHBOARD_KEYS, TRANSSECTION_KEYS, withSubFilters } = require("../utils/transsectionKeyMap");
const { calculateGrowth } = require("../utils/transsectionDate.utils");
const moment = require("moment");
const { findByOrderNumber } = require("../../monri/monriRepository");
const { emitMenuOrderPaymentSockets } = require("@socketIo/orders/orderSocketEmitter");
const { TicketingOrders } = require("@TicketingOrdersModel");
const { UserReservations } = require("@UserReservationsModel");
const MenuOrders = require("@OrdersModel");
const {
  recordPaidCaptureLedger,
} = require("../../ledger/ledgerWriter");
const { monriMinorToEuros } = require("../utils/paymentAmount");

function toWebhookPaymentMethod(method) {
  if (method === "applePay") return "applePay";
  if (method === "googlePay") return "googlePay";
  if (method === "cash") return "cash";
  return "card";
}

async function loadOrderWebhookContext(orderType, orderNumber, fallbackUserId) {
  if (orderType === "menuorders") {
    const order = await MenuOrders.findById(orderNumber)
      .populate("organization", "creator")
      .select("user organization")
      .lean();
    if (!order) return null;
    return {
      user: order.user,
      organization: order.organization?._id || order.organization,
      companyOrganizer: order.organization?.creator,
    };
  }

  if (orderType === "ticketingbookings") {
    const order = await TicketingOrders.findById(orderNumber)
      .select("user organization companyOrganizer")
      .lean();
    if (!order) return null;
    return {
      user: order.user,
      organization: order.organization,
      companyOrganizer: order.companyOrganizer,
    };
  }

  if (orderType === "userreservations") {
    const reservation = await UserReservations.findById(orderNumber)
      .select("userId organizationId companyOrganizer")
      .lean();
    if (!reservation) return null;
    return {
      user: reservation.userId || fallbackUserId,
      organization: reservation.organizationId,
      companyOrganizer: reservation.companyOrganizer,
    };
  }

  return null;
}

async function loadMenuOrderForPaymentSockets(orderType, orderNumber) {
  if (orderType === "menuorders") {
    return MenuOrders.findById(orderNumber);
  }

  if (orderType === "userreservations") {
    const reservation = await UserReservations.findById(orderNumber)
      .select("preOrderMenuItemsOrder")
      .lean();
    if (!reservation?.preOrderMenuItemsOrder) return null;
    return MenuOrders.findById(reservation.preOrderMenuItemsOrder);
  }

  if (orderType === "ticketingbookings") {
    const reservation = await UserReservations.findOne({
      ticketingOrderRef: orderNumber,
    })
      .select("preOrderMenuItemsOrder")
      .lean();
    if (!reservation?.preOrderMenuItemsOrder) return null;
    return MenuOrders.findById(reservation.preOrderMenuItemsOrder);
  }

  return null;
}

async function emitPaymentOrderSockets({
  orderType,
  orderId,
  status,
  includeNewOrder = true,
}) {
  try {
    const order = await loadMenuOrderForPaymentSockets(orderType, orderId);
    if (!order) return;
    emitMenuOrderPaymentSockets(order, status, { includeNewOrder });
  } catch (err) {
    console.error("Payment ORDER_UPDATE emit failed:", err);
  }
}

const processPaymentWebhook = async ({
  provider,
  payload,
}) => {

  //get monri payment method by orderNumber
  let monriPaymentMethod = await findByOrderNumber(payload.transaction.orderNumber);
  let paymentMethod = toWebhookPaymentMethod(
    monriPaymentMethod ? monriPaymentMethod.paymentMethod : "card",
  );
  const event = await webhookRepository.saveIfNotProcessed({
    provider,
    orderNumber: payload.transaction.orderNumber,
    orderType: payload.transaction.metadata.type,
    user: payload.user,
    companyOrganizer: payload.transaction.metadata.companyOrganizer,
    organization: payload.transaction.metadata.organization,
    transactionId: payload.transaction.id,
    paymentStatus: payload.transaction.status,
    amount: payload.transaction.amount,
    paymentMethod,
    payload,
  });

  let orderType = payload.transaction.metadata.type;
  let orderId = payload.transaction.orderNumber;
  const result = {
    status: payload.transaction.status,
    transactionId: payload.transaction.id,
    // What the guest actually paid with on Monri (card / applePay / googlePay),
    // recorded on tickets and reservations and on their ledger entries (#66, Q&A #19).
    paymentMethod: paymentMethod === "cash" ? null : paymentMethod,
  };

  if (event) {
    if (orderType === "ticketingbookings") {
      await ticketingOrderFinalizerService({ orderId, result });
    }

    if (orderType === "tickettransfer") {
      let metadata = payload.transaction.metadata
      await ticketingTransferFinalizerService({ bookingId: metadata.bookingId, userId: metadata.userId, newUserId: metadata.newUserId, result: payload.transaction });
    }

    if (orderType === "userreservations") {
      await reservationOrderFinalizerService({
        reservationId: orderId,
        result,
      });
    }
    if (orderType === "menuorders") {
      await menuOrderFinalizerService({
        menuOrderId: orderId,
        result,
      });
    }
    if (orderType === "subscription") {
      await subscriptionPaymentFinalizerService({
        transaction: monriPaymentMethod || {
          orderNumber: orderId,
          orderType,
          userId: payload.user,
        },
        result,
      });
    }
  }

  // Late capture on a closed menu order / reservation / ticket order: the
  // finalizer records it and refunds it (late_capture). No staff socket, no
  // ledger capture here, no confirmation (Monri v1.4 §3.3, v1.9 §6.4).
  let lateCaptureOnClosedOrder = false;
  if (orderType === "menuorders" && result.status === "paid") {
    const closed = await MenuOrders.findById(orderId).select("status paymentStatus").lean();
    lateCaptureOnClosedOrder =
      ["expired", "cancelled", "rejected"].includes(closed?.status) ||
      closed?.paymentStatus === "refunded";
  }
  if (orderType === "userreservations" && result.status === "paid") {
    const { UserReservations } = require("@UserReservationsModel");
    const closed = await UserReservations.findById(orderId).select("status").lean();
    lateCaptureOnClosedOrder = ["cancelled", "rejected"].includes(closed?.status);
  }
  if (orderType === "ticketingbookings" && result.status === "paid") {
    const { TicketingOrders } = require("@TicketingOrdersModel");
    const closed = await TicketingOrders.findById(orderId).select("status").lean();
    lateCaptureOnClosedOrder = closed?.status === "cancelled";
  }

  if (!lateCaptureOnClosedOrder) {
    await emitPaymentOrderSockets({
      orderType,
      orderId,
      status: result.status,
      includeNewOrder: !event,
    });
  }

  if (result.status === "paid" && !lateCaptureOnClosedOrder) {
    // Idempotent payout ledger row (orderId+module). Finalizers also write;
    // duplicate webhook / redirect fulfill is safe.
    if (
      orderType === "ticketingbookings" ||
      orderType === "menuorders" ||
      orderType === "userreservations" ||
      orderType === "subscription"
    ) {
      fireAndForget(
        recordPaidCaptureLedger({
          orderId,
          orderType,
          organization: payload.transaction?.metadata?.organization,
          companyOrganizer: payload.transaction?.metadata?.companyOrganizer,
          user: payload.user,
          paymentStatus: "paid",
          paymentMethod,
          providerTransactionId: result.transactionId,
          // Amount resolved from order docs inside recordPaidCaptureLedger when omitted.
        }),
        "LEDGER_WEBHOOK_CAPTURE",
      );
    }

    const fiscalKind = {
      subscription: "subscription_invoice",
      menuorders: "ordering_confirmation",
      userreservations: "reservation_confirmation",
      ticketingbookings: "ticketing_invoices",
    }[orderType];
    // Also enqueued in the finalizers; the jobId makes the second add a no-op.
    if (fiscalKind) {
      fireAndForget(
        enqueueFiscalDocument({ kind: fiscalKind, orderId }),
        "FISCAL_DOCUMENT_ENQUEUE",
      );
    }
  }

  return {
    handled: Boolean(event),
    reason: event ? undefined : "duplicate event",
  };
};

/**
 * Called from Monri success redirect (no app JWT).
 * Same fulfill path as POST /webhooks/payments/monri.
 */
const fulfillMonriRedirectPayment = async ({ tx, payload, status }) => {
  if (!tx?.orderType || tx.orderType === "tickettransfer") {
    return { handled: false, reason: "unsupported_order_type" };
  }

  if (tx.orderType === "subscription") {
    const result = await subscriptionPaymentFinalizerService({
      transaction: tx,
      result: {
        status,
        transactionId:
          payload.id ||
          payload.reference_number ||
          payload.approval_code ||
          String(tx.orderNumber),
      },
    });
    return { handled: Boolean(result?.handled), reason: result?.reason };
  }

  const context = await loadOrderWebhookContext(
    tx.orderType,
    tx.orderNumber,
    tx.userId,
  );

  if (!context?.user || !context?.organization || !context?.companyOrganizer) {
    return { handled: false, reason: "order_context_missing" };
  }

  const transactionId =
    payload.id ||
    payload.reference_number ||
    payload.approval_code ||
    String(tx.orderNumber);

  const result = await processPaymentWebhook({
    provider: "monri",
    payload: {
      user: context.user,
      transaction: {
        id: String(transactionId),
        orderNumber: tx.orderNumber,
        status,
        // tx.amount and Monri's callback amount are minor units. The order
        // documents and the app webhook are euros; store euros here too.
        amount: monriMinorToEuros(
          payload.amount != null && payload.amount !== "" ? payload.amount : tx.amount,
        ),
        metadata: {
          type: tx.orderType,
          companyOrganizer: context.companyOrganizer,
          organization: context.organization,
        },
      },
    },
  });

  return result;
};

/**
 * #8: what an organizer must never receive on a transaction (Filters v5 §2.5):
 * the raw gateway payload (gateway figures) and the ticketing service fee.
 * Commission stays — it is deducted from the organizer's money.
 */
const stripSuperAdminFields = (tx) => {
  if (!tx) return tx;
  const out = { ...tx };
  delete out.payload;
  const pricing = out.orderData?.orderPricing;
  if (pricing) {
    out.orderData = { ...out.orderData, orderPricing: { ...pricing } };
    delete out.orderData.orderPricing.taxAmount;
    delete out.orderData.orderPricing.serviceFee;
  }
  if (out.ticketingorders?.orderPricing) {
    out.ticketingorders = { ...out.ticketingorders, orderPricing: { ...out.ticketingorders.orderPricing } };
    delete out.ticketingorders.orderPricing.taxAmount;
    delete out.ticketingorders.orderPricing.serviceFee;
  }
  return out;
};

const getOrdersTransactionsService = async ({
  isSuperAdmin = false,
  page = 1,
  limit = 10,
  keyword,
  status,
  date,
  startDate,
  endDate,
  companyOrganizer,
  organization,
  orderType,
  startAmount,
  endAmount,
  paymentMethod,
  globalStatusLevel,
  event,
  transfered,
  refunded,
  validationStatus,
  paymentStatus,
  resStartDate, resEndDate,
  resDate,
  resStartTime,
  resEndTime,
  timezone,
  futureRes,
  pastRes,
  minimalSpendRes,
  prePay,
  ticketRequiredRes,
  cancelledRes,
  noShowRes,
  orderStatus,
  deliveryMethod,
  category,
  menuSaleItme,
  promotionOrders,
  eventBasedOrder,
  sortBy,
  sortOrder

}) => {

  const match = {};

  if (companyOrganizer) match.companyOrganizer = new mongoose.Types.ObjectId(companyOrganizer);
  if (organization) match.organization = { $in: organization };
  if (status) match.paymentStatus = status;
  if (orderType) match.orderType = orderType;
  if (paymentMethod) match.paymentMethod = paymentMethod;
  if (paymentStatus) match.paymentStatus = paymentStatus;
  if (validationStatus) match.validationStatus = validationStatus;
  if (minimalSpendRes) {
    match.$expr = {
      $gte: [{ $toDouble: "$amount" }, Number(minimalSpendRes)]
    }
  }


  if (startDate || endDate || date) {
    match.createdAt = {};
    if (startDate) match.createdAt.$gte = new Date(startDate);
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      match.createdAt.$lte = end;
    }
    if (date) {
      match.createdAt.$gte = new Date(date);
      match.createdAt.$lt = new Date(new Date(date).setDate(new Date(date).getDate() + 1));
    }
    if (!Object.keys(match.createdAt).length) delete match.createdAt;
  }
  if (
    startAmount !== undefined && startAmount !== null && startAmount !== "" ||
    endAmount !== undefined && endAmount !== null && endAmount !== ""
  ) {
    match.$expr = {};
    const conditions = [];

    if (startAmount !== undefined && startAmount !== null && startAmount !== "") {
      conditions.push({
        $gte: [{ $toDouble: "$amount" }, Number(startAmount)],
      });
    }

    if (endAmount !== undefined && endAmount !== null && endAmount !== "") {
      conditions.push({
        $lte: [{ $toDouble: "$amount" }, Number(endAmount)],
      });
    }

    if (conditions.length === 1) {
      match.$expr = conditions[0];
    } else {
      match.$expr = { $and: conditions };
    }
  }


  const skip = (page - 1) * limit; ``
  let resStartTimeUtc, resEndTimeUtc;
  if (resDate) {
    if (resStartTime) {
      // Convert the start date + time to UTC using the existing convertTimezoneToUtc function

      resStartTimeUtc = convertTimezoneToUtc(
        `${resDate} ${resStartTime}`,
        timezone,
        "YYYY-MM-DD hh:mm",
        "YYYY-MM-DDTHH:mm:ss.SSSZ" // Ensure UTC format with 'Z'
      );
      resStartTimeUtc = new Date(resStartTimeUtc.replace("+00:00", "Z"));
    }

    if (resEndTime) {
      // Convert the end date + time to UTC using the existing convertTimezoneToUtc function
      resEndTimeUtc = convertTimezoneToUtc(
        `${resDate} ${resEndTime}`,
        timezone,
        "YYYY-MM-DD hh:mm",
        "YYYY-MM-DDTHH:mm:ss.SSSZ" // Ensure UTC format with 'Z'
      );
      resEndTimeUtc = new Date(resEndTimeUtc.replace("+00:00", "Z"));
    }
  }
  // Now you can use resStartTimeUtc and resEndTimeUtc for comparison in MongoDB


  const [transactions, totalFiltered] = await Promise.all([
    webhookRepository.getOrdersTransactions({ match, keyword, skip, limit, globalStatusLevel, event, transfered, refunded, validationStatus, orderType, resStartDate, resEndDate, resDate, resStartTimeUtc, resEndTimeUtc, futureRes, pastRes, prePay, ticketRequiredRes, cancelledRes, noShowRes, orderStatus, deliveryMethod, category, menuSaleItme, promotionOrders, eventBasedOrder, sortBy, sortOrder }),
    webhookRepository.countOrdersTransactions({ match, keyword, globalStatusLevel, event, transfered, refunded, validationStatus, orderType, resStartDate, resEndDate, resDate, resStartTimeUtc, resEndTimeUtc, futureRes, pastRes, prePay, ticketRequiredRes, cancelledRes, noShowRes, orderStatus, deliveryMethod, category, menuSaleItme, promotionOrders, eventBasedOrder })
  ]);
  const meta = generateMeta(page, limit, totalFiltered);
  return {
    transactions: isSuperAdmin ? transactions : transactions.map(stripSuperAdminFields),
    meta
  };
};

const getOrdersTransactionDetailsService = async ({ id, scope }) => {
  if (!Types.ObjectId.isValid(id)) {
    throw new Error("invalid_transaction_id");
  }
  const transactionDetails = await webhookRepository.getOrdersTransactionDetails({ id });

  if (!transactionDetails) {
    throw new Error("transaction_not_found");
  }
  if (scope && !scope.isSuperAdmin) {
    // #8: another company's transaction reads as not found.
    const orgId = String(transactionDetails.organization?._id || transactionDetails.organization || "");
    const allowed = (scope.organizations || []).map(String);
    if (!orgId || !allowed.includes(orgId)) return null;
    return stripSuperAdminFields(transactionDetails);
  }
  return transactionDetails;
};

const getTransactionStatsService = async ({ isSuperAdmin = true, dateFilter, timezone, companyOrganizer, organizations }) => {
  const stats = await webhookRepository.getTransactionStats({ dateFilter, timezone, companyOrganizer, organizations });
  return {
    stats: [
      // ---------------- USERS ----------------
      {    // used 
        key: "totalTransactions",
        title: TRANSSECTION_KEYS.totalTransactions.title,
        value: stats.totalTransactionsCurrent || 0,
        growth: calculateGrowth(
          stats.totalTransactionsCurrent,
          stats.totalTransactionsPrevious
        ),
        ...withSubFilters("totalTransactions"),
      },
      {
        key: "totalAmount",
        title: TRANSSECTION_KEYS.totalAmount.title,
        value: stats.totalAmountCurrent || 0,
        growth: calculateGrowth(
          stats.totalAmountCurrent,
          stats.totalAmountPrevious
        ),
        ...withSubFilters("totalAmount"),
      },
      // {  // used
      //  key: "totalUsers",
      //  title: TRANSSECTION_KEYS.totalUsers.title,
      //   value: stats.totalUsersCurrent || 0,
      //   growth: calculateGrowth(
      //    stats.totalUsersCurrent,
      //    stats.totalUsersPrevious
      //   ),
      //   ...withSubFilters("totalUsers"),
      // },

      {
        key: "totalCommission",  // used 
        title: TRANSSECTION_KEYS.totalCommission.title,
        value: stats.totalCommissionCurrent || 0,
        growth: calculateGrowth(
          stats.totalCommissionCurrent,
          stats.totalCommissionPrevious
        ),
        ...withSubFilters("totalCommission"),
      },
      isSuperAdmin && {
        key: "serviceFee",  // used — superadmin only (#8)
        title: TRANSSECTION_KEYS.serviceFee.title,
        value: stats.serviceFeeCurrent || 0,
        growth: calculateGrowth(
          stats.serviceFeeCurrent,
          stats.serviceFeePrevious
        ),
        ...withSubFilters("serviceFee"),
      },
      {
        key: "organizerPayout",  // used 
        title: TRANSSECTION_KEYS.organizerPayout.title,
        value: stats.totalOrganizerPayoutCurrent || 0,
        growth: calculateGrowth(
          stats.totalOrganizerPayoutCurrent,
          stats.totalOrganizerPayoutPrevious
        ),
        ...withSubFilters("organizerPayout"),
      },

    ].filter(Boolean)
  };
};

module.exports = {
  processPaymentWebhook,
  fulfillMonriRedirectPayment,
  getOrdersTransactionsService,
  getOrdersTransactionDetailsService,
  getTransactionStatsService,
};
