const orderService = require("./orderService");
const { orderScopeCheck } = require("../../../commonModules/menuItemsAndOrders/orderScope");
const {
  isPleisMethod,
  isWalkUpCustomer,
} = require("../../../commonModules/menuItemsAndOrders/paymentMethods");
const { sendResponse, getReadableErrorMessage, validateParams, parsePaginationParams } = require("@utils/responseUtil");

const placeOrder = async (req, res) => {
  const {
    items = [],
    combos = [],
    notes,
    paymentMethod = null,
    pickupType,
    tableNumber,
    deliveryOption,
    promoCode,
    userId,
    paymentTiming,
    tip,
    reservationId,
  } = req.body;
  // Only staff place orders for someone else (scanned customer or walk-up,
  // via /app/staff/menu/orders). Everyone else orders as themselves.
  const orderUserId = req.user?.userType === "staff" && userId ? userId : req.user._id;
  try {
    console.log("[placeOrder] payload", JSON.stringify({
      userId: orderUserId,
      paymentMethod,
      paymentTiming,
      pickupType,
      tableNumber,
      deliveryOption,
      tip,
      promoCode: promoCode || null,
      reservationId: reservationId || null,
      notes: notes || null,
      items,
      combos,
    }));

    // Staff enter the destination as pickupType + a typed table number (no
    // delivery-option picker), and payment timing falls back to the service
    // default (payLater for cash / terminal / other). Both are still validated
    // when sent. Guest orders keep requiring a delivery option and a timing.
    const isStaffOrder = req.user?.userType === "staff";

    let validateData = {
      rawData: ["paymentMethod", isStaffOrder ? "pickupType" : "deliveryOption"],
      enumFields: {
        pickupType: ["counter", "tableService"], // #146: no "togo" destination
        paymentMethod: ["applePay", "card", "googlePay", "cash", "cardTerminal", "other", "voucher", "payLater"],
      },
      objectIdFields: ["deliveryOption"],
    };

    if (pickupType === "tableService") {
      validateData.rawData.push("tableNumber");
    }
    if (paymentTiming === undefined && !isStaffOrder) {
      validateData.rawData.push("paymentTiming");
    }
    if (paymentTiming !== undefined) {
      validateData.enumFields.paymentTiming = ["payNow", "payLater"];
    }

    if (!validateParams(req, res, validateData)) return;

    if (isStaffOrder && isWalkUpCustomer(orderUserId) && isPleisMethod(paymentMethod)) {
      return sendResponse({
        res,
        statusCode: 400,
        translationKey: "walk_up_order_pay_at_venue",
      });
    }

    const { order } = await orderService.placeOrder({
      userId: orderUserId,
      timezone: req.user.timezone,
      items,
      combos,
      notes,
      paymentMethod,
      pickupType,
      tableNumber,
      promoCode,
      tip,
      reservationId,
      deliveryOption,
      paymentTiming,
    });

    console.log("[placeOrder] result", JSON.stringify({
      orderNumber: order?.orderNumber,
      _id: order?._id,
      organization: order?.organization?._id || order?.organization,
      status: order?.status,
      paymentStatus: order?.paymentStatus,
      paymentMethod: order?.paymentMethod,
      paymentTiming: order?.paymentTiming,
      hideUntilPaid: order?.hideUntilPaid,
      totalPrice: order?.totalPrice,
      postOrderFlow: order?.postOrderFlow,
      guestNextStep: order?.guestNextStep,
      nextActions: order?.nextActions,
    }));

    return sendResponse({
      res,
      statusCode: 201,
      translationKey: "order_placed_successfully",
      data: order,
    });
  } catch (error) {
    console.error("[placeOrder] error", {
      message: error?.message,
      paymentMethod,
      paymentTiming,
      pickupType,
    });
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: readableError.statusCode || 400,
      translationKey: readableError.message,
      error,
    });
  }
};

const updateOrderDetails = async (req, res) => {
  const {
    items,
    combos,
    notes,
    paymentMethod,
    pickupType,
    tableNumber,
    deliveryOption,
    promoCode,
    tip,
    reservationId,
  } = req.body;

  const { id: orderId } = req.params;

  try {
    const validateData = {
      rawData: [],
      enumFields: {},
      objectIdFields: [],
    };

    // Validate only if field was provided
    if (pickupType !== undefined) {
      validateData.rawData.push("pickupType");

      validateData.enumFields.pickupType = ["counter", "tableService"]; // #146
    }

    if (paymentMethod !== undefined) {
      validateData.rawData.push("paymentMethod");

      validateData.enumFields.paymentMethod = ["applePay", "card", "googlePay", "cash", "cardTerminal", "other", "voucher", "payLater"];
    }

    if (reservationId !== undefined && reservationId !== null && reservationId !== "") {
      validateData.objectIdFields.push("reservationId");
    }

    // tableNumber is required when changing pickupType
    // to tableService
    if (pickupType === "tableService" && tableNumber === undefined) {
      validateData.rawData.push("tableNumber");
    }

    if (!validateParams(req, res, validateData)) return;

    if (!orderId) {
      throw new Error("Order ID is required");
    }

    // Always the logged-in user: the service only lets the order's owner update
    // it, and promo / reservation voucher are applied to this user.
    const { order } = await orderService.updateOrder({
      orderId,
      userId: req.user._id,
      timezone: req.user.timezone,

      // Keep these undefined if not supplied.
      // undefined = don't update.
      items,
      combos,
      notes,
      paymentMethod,
      pickupType,
      tableNumber,
      deliveryOption,
      promoCode,
      tip,
      reservationId,
    });

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "order_updated_successfully",
      data: order,
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);

    return sendResponse({
      res,
      statusCode: readableError.statusCode || 400,
      translationKey: readableError.message,
      error,
    });
  }
};

const addMoreItemsToOrder = async (req, res) => {
  const { orderId, items } = req.body;
  try {
    let validateData = {
      rawData: ["orderId", "items"],
    };

    if (!validateParams(req, res, validateData)) return;

    const { order } = await orderService.addMoreItemsToOrder({
      userId: req.user._id,
      timezone: req.user.timezone,
      orderId,
      items,
    });

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "items_added_to_order_successfully",
      data: order,
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: readableError.statusCode || 400,
      translationKey: readableError.message,
      error,
    });
  }
};

const getOrderDetails = async (req, res) => {
  const { id } = req.params;

  if (!validateParams(req, res, { pathParams: ["id"], objectIdFields: ["id"] })) return;
  const timezone = req.user.timezone || "Asia/Kolkata";

  try {
    // The order's own guest, or staff / organizer of its venue, or admin
    // (the staff app reads orders through /app/staff/menu/orders/:id).
    const result = await orderService.getOrderDetails(id, timezone, async (order) => {
      if (String(order.user?._id || order.user) === String(req.user._id)) return;
      await orderScopeCheck(req)(order);
    });
    if (!result || !result.order) {
      return sendResponse({ res, statusCode: 404, translationKey: "order_not_found" });
    }
    const { order } = result;
    // Refund state for the guest app: processing / partly refunded / refunded (Monri v1.9 §6).
    const { refundSummaryFor } = require("../../../commonModules/paymentsIntegrations/refunds/refundSummary");
    const refundSummary = await refundSummaryFor({ module: "ORDERING", orderId: order._id || id }).catch(() => null);
    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "order_details_fetched_successfully",
      data: { ...(typeof order.toObject === "function" ? order.toObject() : order), refundSummary },
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: readableError.statusCode || 400,
      translationKey: readableError.message,
      error,
    });
  }
};

const getUserOrders = async (req, res) => {
  try {
    const { page, limit } = parsePaginationParams(req);
    const { orders: rawOrders, meta } = await orderService.getUserOrders(req.user._id, page, limit);
    // Partly refunded / refund processing on the order list (Monri v1.9 §6).
    const { refundSummariesFor } = require("../../../commonModules/paymentsIntegrations/refunds/refundSummary");
    const list = Array.isArray(rawOrders) ? rawOrders : [];
    const summaries = await refundSummariesFor({ module: "ORDERING", orderIds: list.map((o) => o._id).filter(Boolean) }).catch(
      () => new Map(),
    );
    const orders = Array.isArray(rawOrders)
      ? list.map((o) => {
          const plain = typeof o.toObject === "function" ? o.toObject() : o;
          return { ...plain, refundSummary: summaries.get(String(plain._id)) || null };
        })
      : rawOrders;

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "orders_fetched_successfully",
      data: orders,
      meta,
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: readableError.statusCode || 400,
      translationKey: readableError.message,
      error,
    });
  }
};

module.exports = { placeOrder, getOrderDetails, getUserOrders, addMoreItemsToOrder, updateOrderDetails };
