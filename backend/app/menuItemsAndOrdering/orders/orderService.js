const {
  VOUCHER_METHOD,
  isPleisMethod,
  isOffAppMethod,
  enabledMethodsFor,
  buildPaymentMethodLabel,
} = require("../../../commonModules/menuItemsAndOrders/paymentMethods");
const MenuItemsModel = require("@MenuItemsModel");
const orderRepo = require("./orderRepository");
const menuItemRepo = require("../menuItems/menuItemsRepository");
const mongoose = require("mongoose");
const clubMemberRepo = require("../../loyalty/clubMembers/clubMembersRepository");
const { UnifiedWalletTransactions } = require("@UnifiedWalletTransactionsModel");

const {
  menuItemOrderFormatter,
} = require("./formatter/menuItemOrderFormatter");
const { generateMeta, fireAndForget } = require("../../../helperUtils/responseUtil");
const {
  sendUserNotifications,
} = require("../../../controllers/communicationController");
const { NotificationTypes } = require("@NotificationsModel");
const { notifyStaffNewOrder } = require("./notifyStaffNewOrder");
const Organizations = require("@OrganizationModel");
const {
  emitOrderEvent,
  emitOrderUpdate,
} = require("@socketIo/orders/orderSocketEmitter");
const {
  findAppUserByIdWithProjectionService,
} = require("../../usersManagement/usersService");
const {
  getCheckedInStaffForOrganization,
} = require("../../../staff/organizations/organizationRepository");
const {
  usePromoCode,
  calculatePromoDiscount,
  releasePromoCode,
} = require("../../promoCode/promoCodeRepository");
const {
  getOrgCompanyOrganizer,
} = require("../../organizationProfile/organizationProfileRepository");
const { calculateItemPrice } = require("./formatter/calculateItemPrice");
const {
  calculateComboPrice,
} = require("../menuItems/formatter/formatMenuItemsCombos");
const {
  getWallet,
} = require("../../../app/loyalty/clubMembers/clubMembersRepository");
const {
  getLatestUserReservations,
  validateReservationForOrder,
  consumeReservationVoucher,
} = require("../../../admin/reservation/reservationRepository");
const DeliveryOptions = require("@DeliveryOptionsModel");
const {
  getSetttings,
} = require("../../../admin/inAppOrdering/settings/setting/settingRepository");
const {
  isOrderingEnabled,
} = require("../../../admin/menuManagement/menu/menusRepository");
const {
  assertOrganizerBillkoReady,
} = require("../../../commonModules/paymentsIntegrations/billko/billkoCredentials");
const {
  maybeSendFreeMenuOrderConfirmation,
} = require("../../../helperUtils/plainConfirmationEmailService");
const { maybeEnqueueOrderingConfirmation } = require("../../../commonModules/fiscalDocuments/fiscalTiming");
const {
  menuOrderFinalizerService,
} = require("../../../commonModules/paymentsIntegrations/dummyChargeForTesting/orderFinalizers/menuOrderFinalizerService");
const {
  isAwaitingInAppPayment,
  visibleOnOrderBoardMatch,
} = require("../../../commonModules/menuItemsAndOrders/orderVisibilityFilter");
const {
  resolvePostOrderFlow,
  resolveStaffNextActions,
  resolveGuestNextStep,
} = require("../../../commonModules/menuItemsAndOrders/orderLifecycle");

const assertPaymentMethodAllowed = (setting, paymentMethod, paymentTiming) => {
  const methods = setting?.paymentMethod || {};
  // A voucher covering the whole order needs no method (Legal_req_features_2 §1).
  if (paymentMethod === VOUCHER_METHOD) return;

  // #68: the guest's method must be one the venue has enabled. The app shows
  // this message and refreshes the list when a method was switched off meanwhile.
  if (!enabledMethodsFor(setting).includes(paymentMethod)) {
    const err = new Error("payment_method_not_available");
    err.statusCode = 400;
    throw err;
  }
  // payNow setting: in-app methods must settle up front; payLater timing only when payNow is off
  if (isPleisMethod(paymentMethod) && paymentTiming === "payLater" && methods.payNow === true) {
    const err = new Error(
      "Pay later is not enabled for in-app payments at this organization",
    );
    err.statusCode = 400;
    throw err;
  }
  if (
    isPleisMethod(paymentMethod) &&
    paymentTiming === "payNow" &&
    methods.payNow !== true &&
    methods.inAppPayment === true
  ) {
    // in-app allowed only as settle-later — reject forced payNow
    const err = new Error(
      "Pay now is not enabled for this organization",
    );
    err.statusCode = 400;
    throw err;
  }
};

/**
 * If ANY line (or combo component) requires staff confirmation, the whole
 * order stays Pending even when automaticOrderAcceptance is on.
 */
const orderNeedsConfirmation = (orderItems = [], orderCombos = []) => {
  const itemNeedsConfirm = (item) =>
    item?.status === "pending" ||
    item?.menuItemSnapShot?.isRequiresOrderConfirmation === true;

  if (orderItems.some(itemNeedsConfirm)) return true;

  return orderCombos.some((combo) =>
    (combo.items || []).some(itemNeedsConfirm),
  );
};

/**
 * Euro amount rounded to cents. Sums of prices like 2.8 + 6.4 + 29.7 leave
 * floating-point noise (38.900000000000006); every stored money value goes
 * through this. Same rounding as the Monri cents conversion (toCents).
 */
const round2 = (value) =>
  Math.round(Number(((Number(value) || 0) * 100).toFixed(6))) / 100;

const buildPricedMenuItemSnapshot = (menuItem) => {
  const priceInfo = calculateItemPrice(menuItem);
  const unitPrice = round2(priceInfo.originalPrice);
  const unitFinalPrice = round2(priceInfo.finalPrice);
  const saleDiscountPerUnit = round2(priceInfo.saleDiscount);
  return {
    menuItem: menuItem._id,
    unitPrice,
    unitFinalPrice,
    saleDiscountPerUnit,
    menuItemSnapShot: JSON.parse(
      JSON.stringify({
        ...menuItem,
        originalPrice: unitPrice,
        salePrice: unitFinalPrice,
        hasDiscount: saleDiscountPerUnit > 0,
      }),
    ),
  };
};

const resolveComboComponentMenuItemId = (entry) => {
  if (!entry) return null;
  // Nested schema: { menuItem: ObjectId|doc, quantity }
  if (typeof entry === "object" && entry.menuItem != null) {
    const ref = entry.menuItem;
    return ref._id || ref;
  }
  // Legacy flat ObjectId / populated doc
  return entry._id || entry;
};

const validateComboSelection = (cartCombo, combo) => {
  const requiredItemIds = (combo.menuItems || [])
    .map((entry) => resolveComboComponentMenuItemId(entry))
    .filter(Boolean)
    .map((id) => id.toString());
  const selectedIds = (cartCombo.items || []).map((id) => id.toString());

  if (!requiredItemIds.length) {
    throw new Error(`Combo has no menu items: ${cartCombo.combo}`);
  }

  if (selectedIds.length !== requiredItemIds.length) {
    throw new Error(
      `Combo ${cartCombo.combo} requires exactly ${requiredItemIds.length} items`,
    );
  }

  const sortedRequired = [...requiredItemIds].sort();
  const sortedSelected = [...selectedIds].sort();

  if (sortedRequired.join() !== sortedSelected.join()) {
    throw new Error(`Invalid items for combo: ${cartCombo.combo}`);
  }

  const quantity = Number(cartCombo.quantity);
  if (!Number.isFinite(quantity) || quantity < 1) {
    throw new Error(`Invalid quantity for combo: ${cartCombo.combo}`);
  }

  return { selectedIds, quantity };
};

const buildOrderCombos = async ({
  combos = [],
  comboDocs = [],
  userId,
  timezone,
}) => {
  if (!combos.length)
    return { orderCombos: [], combosTotal: 0, combosSaleDiscount: 0 };

  const orderCombos = [];
  let combosTotal = 0;
  let combosSaleDiscount = 0;

  for (const cartCombo of combos) {
    const combo = comboDocs.find((c) => c._id.toString() === cartCombo.combo);
    if (!combo) throw new Error(`Invalid combo: ${cartCombo.combo}`);

    const { selectedIds, quantity } = validateComboSelection(cartCombo, combo);

    const selectedObjectIds = selectedIds.map(
      (id) => new mongoose.Types.ObjectId(id),
    );
    const comboMenuItems = await menuItemRepo.getMenuItemsWithFilters({
      query: { _id: { $in: selectedObjectIds } },
      userId,
      timezone,
    });

    if (comboMenuItems.length !== selectedIds.length) {
      throw new Error(`Invalid combo menu items for combo: ${cartCombo.combo}`);
    }

    const componentQuantityByItemId = new Map(
      (combo.menuItems || []).map((entry) => {
        const id = resolveComboComponentMenuItemId(entry);
        const componentQty = Number(entry?.quantity);
        return [
          id.toString(),
          Number.isFinite(componentQty) && componentQty > 0 ? componentQty : 1,
        ];
      }),
    );

    const pricedItems = selectedIds.map((id) => {
      const item = comboMenuItems.find((m) => m._id.toString() === id);
      const priceInfo = calculateItemPrice(item);
      return {
        ...item,
        salePrice: priceInfo.finalPrice,
        basePrice: priceInfo.originalPrice,
        quantity: componentQuantityByItemId.get(id) || 1,
      };
    });

    const comboPriceInfo = calculateComboPrice(
      combo.priceMode,
      combo.price,
      pricedItems,
    );

    const unitPrice = round2(comboPriceInfo.originalPrice);
    const unitFinalPrice = round2(comboPriceInfo.salePrice);
    const saleDiscountPerUnit = round2(Math.max(unitPrice - unitFinalPrice, 0));
    const finalPrice = round2(unitFinalPrice * quantity);

    combosTotal = round2(combosTotal + unitPrice * quantity);
    combosSaleDiscount = round2(combosSaleDiscount + saleDiscountPerUnit * quantity);

    const comboItems = selectedIds.map((id) => {
      const menuItem = comboMenuItems.find((m) => m._id.toString() === id);
      const priced = buildPricedMenuItemSnapshot(menuItem);
      return {
        menuItem: priced.menuItem,
        menuItemSnapShot: priced.menuItemSnapShot,
        quantity: componentQuantityByItemId.get(id) || 1,
      };
    });

    orderCombos.push({
      combo: combo._id,
      quantity,
      items: comboItems,
      unitPrice,
      unitFinalPrice,
      saleDiscountPerUnit,
      finalPrice,
      comboSnapShot: JSON.parse(
        JSON.stringify({
          _id: combo._id,
          name: combo.name,
          image: combo.image || "",
          description: combo.description || "",
          subCategory: combo.subCategory || null,
          priceMode: combo.priceMode,
          price: combo.price,
          status: combo.status,
          originalPrice: unitPrice,
          salePrice: unitFinalPrice,
          hasDiscount: comboPriceInfo.hasDiscount,
        }),
      ),
    });
  }

  return { orderCombos, combosTotal, combosSaleDiscount };
};

const getStaffIdsByOrganization = async (organizationId) => {
  if (!mongoose.Types.ObjectId.isValid(organizationId)) {
    throw new Error("Invalid organization ID");
  }

  const organization = await Organizations.findById(organizationId, {
    staff: 1,
  }).lean();

  if (!organization || !organization.staff) {
    return [];
  }

  // Extract staff user IDs
  const staffIds = organization.staff
    .map((item) => item.user)
    .filter(Boolean)
    .map((id) => id.toString());

  return staffIds;
};
// 1️⃣ Place an order
const placeOrder = async ({
  userId,
  timezone,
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
  paymentTiming,
}) => {
  const cartCombos = combos || [];

  if (!items.length && !cartCombos.length) {
    throw new Error("Cart is empty");
  }


  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    let menuItems = [];
    let organizationId;
    // Staff orders may come without a delivery option (pickupType + tableNumber
    // only); findOne({ _id: undefined }) would match an arbitrary option.
    const deliveryOptionData = deliveryOption
      ? await DeliveryOptions.findOne({ _id: deliveryOption }).lean()
      : null;
    if (deliveryOption && !deliveryOptionData) {
      throw new Error("Invalid delivery option");
    }
    // #146: To go is not a delivery destination (removed for legal reasons). Legacy
    // toGo options left in the DB must not accept orders; isTogo stays an item attribute.
    if (String(deliveryOptionData?.deliveryMethod || "").toLowerCase() === "togo") {
      throw new Error("to_go_is_not_a_delivery_destination");
    }
    if (items?.length) {
      const itemIds = items.map((i) => new mongoose.Types.ObjectId(i.menuItem));
      menuItems = await menuItemRepo.getMenuItemsWithFilters({
        query: { _id: { $in: itemIds } },
        userId,
        timezone,
      });

      if (!menuItems.length) throw new Error("Invalid items in cart");

      // 18+ items can never be ordered for takeaway / delivery (Legal spec section 3).
      // deliveryOption.deliveryMethod uses "toGo", request pickupType uses "togo".
      const isTakeaway = [deliveryOptionData?.deliveryMethod, pickupType].some(
        (m) => String(m || "").toLowerCase() === "togo"
      );
      if (isTakeaway) {
        const restricted = await MenuItemsModel.exists({ _id: { $in: itemIds }, ageRestricted: true });
        if (restricted) {
          const err = new Error("age_restricted_items_not_available_for_takeaway");
          err.statusCode = 400;
          throw err;
        }
      }

      const orgData = await menuItemRepo.getOrganizationIdByMenuItemId(
        menuItems[0].menu,
      );
      organizationId = orgData.organization;
      const isOrderingEnabledForMenu = orgData.isOrderingEnabled;
      if (!isOrderingEnabledForMenu) {
        throw new Error("In-app ordering is not enabled for this organization");
      }
    }

    let comboDocs = [];
    if (cartCombos.length) {
      const comboIds = cartCombos.map(
        (c) => new mongoose.Types.ObjectId(c.combo),
      );
      comboDocs = await menuItemRepo.getMenuItemsCombosWithFilters({
        query: { _id: { $in: comboIds } },
      });

      if (comboDocs.length !== cartCombos.length) {
        throw new Error("Invalid combos in cart");
      }

      const firstComboItemId = resolveComboComponentMenuItemId(
        comboDocs[0].menuItems?.[0],
      );
      if (!firstComboItemId) throw new Error("Invalid combos in cart");

      const comboOrgData =
        await menuItemRepo.getOrganizationIdFromMenuItem(firstComboItemId);
      const comboOrgId = comboOrgData?.organization ?? comboOrgData;

      if (!organizationId) {
        organizationId = comboOrgId;
        if (comboOrgData?.isOrderingEnabled === false) {
          throw new Error("In-app ordering is not enabled for this organization");
        }
      } else if (comboOrgId.toString() !== organizationId.toString()) {
        throw new Error(
          "Combos and items must belong to the same organization",
        );
      }
    }

    const companyOrganizer = await getOrgCompanyOrganizer(organizationId);
    // #18 module gating: no new orders without Ordering in the Company's plan
    // (guest app and staff app both place orders here).
    await require("../../../commonModules/subscriptions/company/moduleAccess").assertModule(companyOrganizer?._id || companyOrganizer, "ordering");
    await assertOrganizerBillkoReady(companyOrganizer);

    const { orderCombos, combosTotal, combosSaleDiscount } =
      await buildOrderCombos({
        combos: cartCombos,
        comboDocs,
        userId,
        timezone,
      });

    // 2️⃣ Prepare order items w/snapshot
    let totalPrice = orderCombos.reduce(
      (sum, combo) => round2(sum + combo.finalPrice),
      0,
    );
    let totalSaleDiscount = combosSaleDiscount;
    let itemsTotal = combosTotal;

    const orderItems = (items || []).map((i) => {
      const menuItem = menuItems.find((m) => m._id.toString() === i.menuItem);
      if (!menuItem) throw new Error(`Invalid menu item: ${i.menuItem}`);

      const priced = buildPricedMenuItemSnapshot(menuItem);
      const finalPrice = round2(priced.unitFinalPrice * i.quantity);

      itemsTotal = round2(itemsTotal + priced.unitPrice * i.quantity);
      totalSaleDiscount = round2(totalSaleDiscount + priced.saleDiscountPerUnit * i.quantity);
      totalPrice = round2(totalPrice + finalPrice);

      const status = menuItem.isRequiresOrderConfirmation === true
        ? "pending"
        : "confirmed";

      return {
        ...priced,
        quantity: i.quantity,
        finalPrice,
        status,
      };
    });

    const isOrderNeedingConfirmation = orderNeedsConfirmation(
      orderItems,
      orderCombos,
    );

    let promoResult = null;

    if (promoCode) {
      promoResult = await usePromoCode(
        {
          promoCode,
          userId,
          companyOrganizer,
          amount: totalPrice,
        },
        session,
      );

      if (promoResult.error) {
        throw new Error(promoResult.error);
      }

      totalPrice = round2(promoResult.finalAmount);
    }
    let voucherAmount = 0;
    if (reservationId) {
      const reservation = await validateReservationForOrder({
        reservationId,
        userId,
        timezone,
        session,
      });

      if (!reservation) {
        throw new Error("Reservation not found or not valid for this user");
      }

      const voucherResult = await consumeReservationVoucher({
        reservation,
        orderAmount: totalPrice,
        session,
      });

      voucherAmount = round2(voucherResult.voucherAmount);
      totalPrice = round2(voucherResult.orderAmountDue);
    }

    const setting = await getSetttings({ organization: organizationId });
    const methods = setting?.paymentMethod || {};
    // Tips are not covered by the reservation voucher (org setting comment).
    totalPrice = round2(totalPrice + Number(tip || 0));

    // Legal_req_features_2 §1: a voucher covering the whole order shows no method
    // selector; it is completed as voucher payment ("Other - Voucher").
    if (voucherAmount > 0 && Number(totalPrice) <= 0) {
      paymentMethod = VOUCHER_METHOD;
    } else if (paymentMethod === VOUCHER_METHOD) {
      // The voucher no longer covers the whole order (balance changed meanwhile):
      // the guest gets the new totals and picks a method for the rest.
      const err = new Error("voucher_no_longer_covers_order");
      err.statusCode = 409;
      throw err;
    }

    const isOnlinePayment = isPleisMethod(paymentMethod);
    // Org setting owns timing for in-app methods (client must not invent payLater when payNow is on)
    const resolvedPaymentTiming = isOnlinePayment
      ? methods.payNow === true
        ? "payNow"
        : "payLater"
      : paymentTiming || "payLater";

    assertPaymentMethodAllowed(setting, paymentMethod, resolvedPaymentTiming);
    let orderData = {
      user: userId,
      organization: organizationId,
      items: orderItems,
      combos: orderCombos,
      totalPrice,
      paymentTiming: resolvedPaymentTiming,
      reservation: reservationId || null,
      priceBreakdown: {
        itemsTotal,
        saleDiscount: totalSaleDiscount,
        promoDiscount: promoCode ? round2(promoResult.discount || 0) : 0,
        voucherDiscount: voucherAmount,
        tax: 0,
        finalTotal: totalPrice,
        promoCode: promoCode || null,
        tip: tip || 0,
      },
      notes,
      paymentMethod,
      paymentMethodLabel: buildPaymentMethodLabel({ paymentMethod, voucherAmount }),
      pickupType: deliveryOptionData?.deliveryMethod || pickupType,
      tableNumber,
      deliveryOption,
      orderType: "online",
    };

    /*
     * Post-Order Screen Flow (acceptance first, then payment timing):
     * 1) Auto-accept? → Confirmed, else Pending (staff Confirm/Reject) — always board-visible
     * 2) Only when auto-accepted AND Pay now AND in-app amount due:
     *    payment happens before Confirmed → hideUntilPaid until gateway succeeds
     * 3) Voucher / promo / free fully settles amount → Paid immediately (no payment screen)
     */
    const autoAccepted =
      setting?.automaticOrderAcceptance === true && !isOrderNeedingConfirmation;
    const payNowEnabled = methods.payNow === true;
    const amountDue = Number(totalPrice) > 0;

    let orderStatus = "pending";
    let hideUntilPaid = false;

    if (autoAccepted) {
      if (isOnlinePayment && payNowEnabled && amountDue) {
        // Pay before Confirmed — hidden until gateway succeeds
        orderStatus = "pending";
        hideUntilPaid = true;
        orderData.lockUntil = new Date(Date.now() + 10 * 60 * 1000);
      } else {
        orderStatus = "confirmed";
        // Cash (payNow or payLater) stays unpaid until staff marks paid.
        // Only fully voucher-/promo-/€0-settled orders are Paid immediately.
        if (!amountDue) {
          orderData.paymentStatus = "paid";
          orderData.paidAt = new Date();
        }
      }
    } else {
      // Staff must accept — Pending stays on the board (Confirm / Reject).
      // Still mark Paid when nothing remains to collect (voucher covered order).
      orderStatus = "pending";
      if (!amountDue) {
        orderData.paymentStatus = "paid";
        orderData.paidAt = new Date();
      }
    }

    orderData.status = orderStatus;
    orderData.hideUntilPaid = hideUntilPaid;

    let order = await orderRepo.createOrder(orderData, session);

    // 5️⃣ Commit atomic transaction

    let formattedOrder = menuItemOrderFormatter(order, timezone);

    //get user details
    let userDetails = await findAppUserByIdWithProjectionService(userId, {
      profileIcon: 1,
      firstName: 1,
      lastName: 1,
      profileIcon: 1,
      email: 1,
      username: 1,
    });
    formattedOrder.user = userDetails;
    await session.commitTransaction();
    session.endSession();

    // Emit socket + staff push only when the order is board-visible.
    // Card/Apple Pay pay-now orders wait until payment finalizer emits NEW_ORDER.
    if (!isAwaitingInAppPayment(order)) {
      emitOrderEvent({
        io: global.io,
        eventName: "NEW_ORDER",
        orderId: order._id,
        organizationId: order.organization,
        userId: order.user,
        data: formattedOrder,
      });
      // Staff app only (never the guest app), opens the order on tap
      fireAndForget(
        notifyStaffNewOrder({ order, formattedOrder, sender: userId }),
        "STAFF_NEW_ORDER_NOTIFICATION",
      );
    }

    // Truly free / €0 orders (no voucher) — plain email, no payment-confirmation PDF.
    // Reservation voucher is a payment method: settle like a normal paid order.
    const voucherPaid =
      Number(order.priceBreakdown?.voucherDiscount || 0) > 0;
    if (!(Number(order.totalPrice) > 0) && !voucherPaid) {
      fireAndForget(
        maybeSendFreeMenuOrderConfirmation(order._id),
        "PLAIN_FREE_MENU_ORDER_CONFIRMATION",
      );
    } else if (order.paymentStatus === "paid") {
      fireAndForget(
        menuOrderFinalizerService({
          menuOrderId: order._id,
          result: { status: "paid", transactionId: order.transactionId || null },
        }),
        "MENU_ORDER_LOYALTY_ON_PAID",
      );
      // Finalizer skips PC enqueue on already-paid (loyalty-only) path; voucher
      // orders are marked paid at placeOrder, so enqueue confirmation here.
      // Idempotent via BullMQ jobId.
      maybeEnqueueOrderingConfirmation(order);
    }

    const postOrderFlow = resolvePostOrderFlow({
      autoAccepted,
      paymentTiming: order.paymentTiming,
      hideUntilPaid: order.hideUntilPaid === true,
      status: order.status,
      paymentStatus: order.paymentStatus,
      totalPrice: order.totalPrice,
    });
    formattedOrder.postOrderFlow = postOrderFlow;
    formattedOrder.nextActions = resolveStaffNextActions(order);
    formattedOrder.guestNextStep = resolveGuestNextStep(order);

    // Auto-accept + Pay now: order is already confirmed at place — ask guest to pay.
    if (formattedOrder.guestNextStep?.payInWallet === true) {
      sendUserNotifications({
        recipientIds: [userId],
        titleKey: "menu_order_confirmed_pay_title",
        bodyKey: "menu_order_confirmed_pay_body",
        bodyValues: { orderNumber: order.orderNumber },
        data: {
          type: NotificationTypes.MENU_ORDER_CONFIRMED,
          orderId: order._id,
          objectType: "menuorders",
        },
        image:
          order.items[0]?.menuItemSnapShot?.image ||
          order.combos[0]?.items[0]?.menuItemSnapShot?.image ||
          null,
        sender: order.organization,
        objectId: order._id,
      });
    }

    return { order: formattedOrder };
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    throw err;
  }
};

const updateOrder = async ({
  orderId,
  userId,
  timezone,
  items,
  combos,
  notes,
  paymentMethod,
  pickupType,
  tableNumber,
  promoCode,
  deliveryOption,
  tip,
  reservationId,
}) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    // 1️⃣ Get existing order
    const existingOrder = await orderRepo.getOrderById(
      orderId,
      userId,
      session,
    );

    if (!existingOrder) {
      throw new Error("Order not found");
    }
    // Guest-side update (PUT /app/menu/orders/:id): only the order's own
    // guest. Venue staff edit through /in-app-ordering/:id/edit.
    if (String(existingOrder.user?._id || existingOrder.user) !== String(userId)) {
      const err = new Error("forbidden");
      err.statusCode = 403;
      throw err;
    }

    // #129: once Paid nothing on the order is edited; the correction is a refund.
    if (["paid", "unpaidClosed", "refunded"].includes(existingOrder.paymentStatus)) {
      const err = new Error("order_locked_after_payment");
      err.statusCode = 409;
      throw err;
    }
    // An expired (unpaid pay-now), cancelled or rejected order is closed: the
    // guest places a new order instead of reviving it.
    if (["expired", "cancelled", "rejected"].includes(existingOrder.status)) {
      const err = new Error("order_closed_for_edit");
      err.statusCode = 409;
      throw err;
    }

    // if (existingOrder.status !== "pending") {
    //   throw new Error("Only orders in pending state can be updated");
    // }

    const organizationId =
      existingOrder.organization?._id || existingOrder.organization;

    // IMPORTANT:
    // undefined = don't update this field
    // [] = explicitly replace with empty array

    const shouldUpdateItems = items !== undefined;
    const shouldUpdateCombos = combos !== undefined;

    let orderItems = existingOrder.items || [];
    let orderCombos = existingOrder.combos || [];

    // =========================================================
    // 2️⃣ UPDATE ITEMS ONLY IF PROVIDED
    // =========================================================
    let orderStatus = existingOrder.status;

    if (shouldUpdateItems) {
      if (!Array.isArray(items)) {
        throw new Error("Items must be an array");
      }

      if (items.length) {
        const itemIds = items.map(
          (item) => new mongoose.Types.ObjectId(item.menuItem),
        );

        const menuItems = await menuItemRepo.getMenuItemsWithFilters({
          query: {
            _id: { $in: itemIds },
          },
          userId,
          timezone,
        });

        if (menuItems.length !== items.length) {
          throw new Error("Invalid items in cart");
        }
        // Make sure all items belong to same organization
        const itemOrg =
          await menuItemRepo.getOrganizationIdByMenuItemId(menuItems[0].menu);
        // The repository returns { organization, isOrderingEnabled }.
        const itemOrganizationId = itemOrg?.organization ?? itemOrg;

        if (itemOrganizationId.toString() !== organizationId.toString()) {
          throw new Error(
            "Items must belong to the same organization as the order",
          );
        }

        orderItems = items.map((item) => {
          const menuItem = menuItems.find(
            (m) => m._id.toString() === item.menuItem.toString(),
          );

          if (!menuItem) {
            throw new Error(`Invalid menu item: ${item.menuItem}`);
          }

          if (!item.quantity || item.quantity <= 0) {
            throw new Error(`Invalid quantity for menu item: ${item.menuItem}`);
          }
          const priced = buildPricedMenuItemSnapshot(menuItem);

          const status = menuItem.isRequiresOrderConfirmation === true
            ? "pending"
            : "confirmed";

          return {
            ...priced,
            quantity: item.quantity,
            finalPrice: round2(priced.unitFinalPrice * item.quantity),
            status,
          };
        });
      } else {
        // Explicit [] means remove all items
        orderItems = [];
      }
    }

    // =========================================================
    // 3️⃣ UPDATE COMBOS ONLY IF PROVIDED (same shape as placeOrder)
    // =========================================================

    if (shouldUpdateCombos) {
      if (!Array.isArray(combos)) {
        throw new Error("Combos must be an array");
      }

      if (combos.length) {
        const comboIds = combos.map(
          (combo) => new mongoose.Types.ObjectId(combo.combo),
        );

        const comboDocs = await menuItemRepo.getMenuItemsCombosWithFilters({
          query: {
            _id: { $in: comboIds },
          },
        });

        if (comboDocs.length !== combos.length) {
          throw new Error("Invalid combos in cart");
        }

        // Validate combo organization
        const firstComboItemId = resolveComboComponentMenuItemId(
          comboDocs[0]?.menuItems?.[0],
        );

        if (!firstComboItemId) {
          throw new Error("Invalid combos in cart");
        }

        const comboOrgData =
          await menuItemRepo.getOrganizationIdFromMenuItem(firstComboItemId);
        const comboOrganizationId =
          comboOrgData?.organization ?? comboOrgData;

        if (comboOrganizationId.toString() !== organizationId.toString()) {
          throw new Error(
            "Combos must belong to the same organization as the order",
          );
        }

        const { orderCombos: newOrderCombos } = await buildOrderCombos({
          combos,
          comboDocs,
          userId,
          timezone,
        });

        orderCombos = newOrderCombos;
      } else {
        // Explicit [] means remove all combos
        orderCombos = [];
      }
    }

    // Customer updates must not auto-confirm. Card/applePay stay pending until
    // paid (same as placeOrder). Cash may confirm only with auto-accept and
    // no items that require confirmation.
    if (
      (shouldUpdateItems || shouldUpdateCombos) &&
      orderStatus === "pending" &&
      (orderItems.length || orderCombos.length)
    ) {
      const paymentForStatus =
        paymentMethod !== undefined
          ? paymentMethod
          : existingOrder.paymentMethod;
      const isOnlinePayment =
        paymentForStatus === "applePay" || paymentForStatus === "card";
      const needsConfirmation = orderNeedsConfirmation(orderItems, orderCombos);

      if (paymentMethod !== undefined) {
        const settingForMethod = await getSetttings({
          organization: organizationId,
        });
        assertPaymentMethodAllowed(
          settingForMethod,
          paymentMethod,
          existingOrder.paymentTiming,
        );
      }

      if (isOnlinePayment || needsConfirmation) {
        orderStatus = "pending";
      } else {
        const setting = await getSetttings({ organization: organizationId });
        if (setting?.automaticOrderAcceptance === true) {
          orderStatus = "confirmed";
        }
      }
    }

    if (
      (shouldUpdateItems || shouldUpdateCombos) &&
      !orderItems.length &&
      !orderCombos.length
    ) {
      throw new Error("Cart is empty");
    }

    // =========================================================
    // 4️⃣ RECALCULATE TOTALS FROM RESULTING ITEMS + COMBOS
    // =========================================================

    let itemsTotal = 0;
    let totalSaleDiscount = 0;
    let totalPrice = 0;

    for (const item of orderItems) {
      const qty = item.quantity || 0;
      // Fresh lines have unitPrice; older saved items may only have finalPrice
      itemsTotal +=
        item.unitPrice != null ? item.unitPrice * qty : item.finalPrice || 0;
      totalSaleDiscount += (item.saleDiscountPerUnit || 0) * qty;
      totalPrice += item.finalPrice || 0;
    }

    for (const combo of orderCombos) {
      const qty = combo.quantity || 0;
      itemsTotal += (combo.unitPrice || 0) * qty;
      totalSaleDiscount += (combo.saleDiscountPerUnit || 0) * qty;
      totalPrice += combo.finalPrice || 0;
    }

    itemsTotal = round2(itemsTotal);
    totalSaleDiscount = round2(totalSaleDiscount);
    totalPrice = round2(totalPrice);

    // =========================================================
    // 5️⃣ OPTIONAL FIELD VALUES
    // =========================================================

    const finalPaymentMethod =
      paymentMethod !== undefined ? paymentMethod : existingOrder.paymentMethod;

    const existingPromoCode = existingOrder.priceBreakdown?.promoCode
      ? String(existingOrder.priceBreakdown.promoCode).trim().toUpperCase()
      : null;

    const finalPromoCode =
      promoCode !== undefined
        ? promoCode && String(promoCode).trim()
          ? String(promoCode).trim().toUpperCase()
          : null
        : existingPromoCode;

    const finalTip =
      tip !== undefined
        ? Number(tip || 0)
        : Number(existingOrder.priceBreakdown?.tip || 0);

    if (finalTip < 0) {
      throw new Error("Invalid tip");
    }

    const existingTip = Number(existingOrder.priceBreakdown?.tip || 0);
    const itemsAndCombosTotal = totalPrice;
    let voucherDiscount = Number(
      existingOrder.priceBreakdown?.voucherDiscount || 0,
    );
    let reservationRef = existingOrder.reservation || null;
    const promoChanged =
      (existingPromoCode || null) !== (finalPromoCode || null);
    const willConsumeUsage = Boolean(finalPromoCode) && promoChanged;

    // =========================================================
    // 6️⃣ PROMO (on items+combos, before tip — same order as placeOrder)
    // =========================================================

    let promoResult = null;

    if (finalPromoCode || (promoChanged && existingPromoCode)) {
      const companyOrganizer = await getOrgCompanyOrganizer(organizationId);

      if (promoChanged && existingPromoCode) {
        await releasePromoCode(
          {
            promoCode: existingPromoCode,
            userId,
            companyOrganizer,
          },
          session,
        );
      }

      if (finalPromoCode) {
        const promoAmount = totalPrice;

        promoResult = willConsumeUsage
          ? await usePromoCode(
              {
                promoCode: finalPromoCode,
                userId,
                companyOrganizer,
                amount: promoAmount,
              },
              session,
            )
          : await calculatePromoDiscount(
              {
                promoCode: finalPromoCode,
                userId,
                companyOrganizer,
                amount: promoAmount,
                skipUsageLimits: true,
              },
              session,
            );

        if (promoResult.error) {
          throw new Error(promoResult.error);
        }

        totalPrice = round2(promoResult.finalAmount);
      }
    }

    // Apply / redeem reservation voucher (items only — tips are not covered).
    // Wallet OrderDetail patches reservationId before card/Apple Pay charge.
    if (reservationId && voucherDiscount <= 0) {
      const reservation = await validateReservationForOrder({
        reservationId,
        userId,
        timezone,
        session,
      });
      if (!reservation) {
        throw new Error("Reservation not found or not valid for this user");
      }
      const voucherResult = await consumeReservationVoucher({
        reservation,
        orderAmount: totalPrice,
        session,
      });
      voucherDiscount = round2(voucherResult.voucherAmount);
      totalPrice = round2(voucherResult.orderAmountDue);
      reservationRef = reservationId;
    } else if (voucherDiscount > 0) {
      totalPrice = round2(totalPrice - Math.min(voucherDiscount, totalPrice));
    }

    totalPrice = round2(totalPrice + finalTip);

    // =========================================================
    // 7️⃣ UPDATE DATA
    // =========================================================

    const updateData = {
      status: orderStatus,

      totalPrice,

      priceBreakdown: {
        itemsTotal,
        saleDiscount: totalSaleDiscount,
        promoDiscount: round2(promoResult?.discount || 0),
        voucherDiscount,
        tax: 0,
        finalTotal: totalPrice,
        promoCode: finalPromoCode || null,
        tip: finalTip,
      },

      // Optional fields:
      ...(notes !== undefined && {
        notes,
      }),

      ...(paymentMethod !== undefined && {
        paymentMethod,
        paymentMethodLabel: buildPaymentMethodLabel({
          paymentMethod,
          voucherAmount: voucherDiscount,
        }),
      }),

      ...(pickupType !== undefined && {
        pickupType,
      }),

      ...(tableNumber !== undefined && {
        tableNumber,
      }),
      ...(deliveryOption !== undefined && {
        deliveryOption,
      }),

      ...(reservationRef
        ? { reservation: reservationRef }
        : {}),

      // Fully covered by voucher after this update — nothing left to charge.
      ...(Number(totalPrice) <= 0 &&
      existingOrder.paymentStatus === "pending"
        ? { paymentStatus: "paid", paidAt: new Date() }
        : {}),

      // Reset payment lock after update
      lockUntil: new Date(Date.now() + 10 * 60 * 1000),
    };

    // Only replace items if items was sent
    if (shouldUpdateItems) {
      updateData.items = orderItems;
    }

    // Only replace combos if combos was sent
    if (shouldUpdateCombos) {
      updateData.combos = orderCombos;
    }

    // =========================================================
    // 8️⃣ UPDATE ORDER
    // =========================================================

    const updatedOrder = await orderRepo.updateOrder(
      { _id: orderId },
      updateData,
      session,
    );

    if (!updatedOrder) {
      throw new Error("Failed to update order");
    }

    // =========================================================
    // 9️⃣ FORMAT RESPONSE
    // =========================================================

    const formattedOrder = menuItemOrderFormatter(updatedOrder, timezone);

    const userDetails = await findAppUserByIdWithProjectionService(userId, {
      profileIcon: 1,
      firstName: 1,
      lastName: 1,
      email: 1,
      username: 1,
    });

    formattedOrder.user = userDetails;

    // =========================================================
    // 🔟 COMMIT
    // =========================================================

    await session.commitTransaction();
    session.endSession();

    // =========================================================
    // 1️⃣1️⃣ SOCKET EVENT
    // =========================================================

    if (isAwaitingInAppPayment(updatedOrder)) {
      // Pay now order still hidden from staff (guest retrying payment): guest only.
      emitOrderEvent({
        io: global.io,
        eventName: "ORDER_UPDATE",
        orderId: updatedOrder._id,
        organizationId: null,
        userId: updatedOrder.user,
        data: updatedOrder,
        updateTypes: ["order"],
      });
    } else {
      emitOrderUpdate(updatedOrder, ["order"]);
    }

    // Voucher fully settled a previously pending order — same PC path as placeOrder.
    const becamePaidViaVoucher =
      existingOrder.paymentStatus === "pending" &&
      updatedOrder.paymentStatus === "paid" &&
      Number(updatedOrder.priceBreakdown?.voucherDiscount || 0) > 0;
    if (becamePaidViaVoucher) {
      fireAndForget(
        menuOrderFinalizerService({
          menuOrderId: updatedOrder._id,
          result: {
            status: "paid",
            transactionId: updatedOrder.transactionId || null,
          },
        }),
        "MENU_ORDER_LOYALTY_ON_VOUCHER_PAID",
      );
      maybeEnqueueOrderingConfirmation(updatedOrder);
    }

    return {
      order: formattedOrder,
    };
  } catch (err) {
    await session.abortTransaction();
    session.endSession();

    throw err;
  }
};

const placePreOrderMenuItemsWithReservation = async ({
  userId,
  timezone,
  items,
  notes,
  reservation,
  paymentMethod,
  userBillingInformation,
  session,
}) => {
  if (!items || !items.length) throw new Error("Cart is empty");

  // 1️⃣ Fetch menu items
  const itemIds = items.map((i) => new mongoose.Types.ObjectId(i.menuItem));

  const menuItems = await menuItemRepo.getMenuItemsWithFilters({
    query: { _id: { $in: itemIds } },
    userId,
    timezone,
  });

  if (!menuItems.length) throw new Error("Invalid items in cart");

  const organizationId = await menuItemRepo.getOrganizationIdByMenuItemId(
    menuItems[0].menu,
  );

  let totalPrice = 0;

  const orderItems = items.map((i) => {
    const menuItem = menuItems.find((m) => m._id.toString() === i.menuItem);
    if (!menuItem) throw new Error(`Invalid menu item: ${i.menuItem}`);

    const priced = buildPricedMenuItemSnapshot(menuItem);
    const finalPrice = round2(priced.unitFinalPrice * i.quantity);
    totalPrice = round2(totalPrice + finalPrice);

    return {
      ...priced,
      quantity: i.quantity,
      finalPrice,
    };
  });

  const orderData = {
    user: userId,
    organization: organizationId,
    items: orderItems,
    totalPrice,
    notes,
    paymentMethod,
    userBillingInformation,
    status: "pending",
    orderType: "preorder",
    reservation,
  };

  let order = await orderRepo.createOrder(orderData, session);

  return order;
};

const addMoreItemsToOrder = async ({
  orderId,
  items,
  userId = null,
  timezone = null,
}) => {
  if (!items || !items.length) throw new Error("No items to add");

  // 1️⃣ Fetch existing order
  const order = await orderRepo.getOrderById(orderId);
  if (!order) throw new Error("Order not found");
  // Only the order's own guest adds to their open bill.
  if (String(order.user?._id || order.user) !== String(userId)) {
    const err = new Error("forbidden");
    err.statusCode = 403;
    throw err;
  }

  if (order.status === "cancelled")
    throw new Error("Cannot add items to a cancelled order");

  // Open bills are settled at the venue: cash, venue card terminal or other.
  if (!isOffAppMethod(order.paymentMethod))
    throw new Error("Cannot add items to this order");

  // 2️⃣ Fetch menu items
  const itemIds = items.map((i) => new mongoose.Types.ObjectId(i.menuItem));
  const menuItems = await menuItemRepo.getMenuItemsWithFilters({
    query: { _id: { $in: itemIds } },
    userId,
    timezone,
  });

  if (!menuItems.length) throw new Error("Invalid items to add");

  let additionalFinalPrice = 0;
  let additionalItemsTotal = 0;
  let additionalSaleDiscount = 0;

  // 3️⃣ Prepare items
  const newOrderItems = items.map((i) => {
    const menuItem = menuItems.find((m) => m._id.toString() === i.menuItem);
    if (!menuItem) throw new Error(`Invalid menu item: ${i.menuItem}`);

    const priced = buildPricedMenuItemSnapshot(menuItem);
    const finalPrice = round2(priced.unitFinalPrice * i.quantity);

    additionalItemsTotal = round2(additionalItemsTotal + priced.unitPrice * i.quantity);
    additionalSaleDiscount = round2(additionalSaleDiscount + priced.saleDiscountPerUnit * i.quantity);
    additionalFinalPrice = round2(additionalFinalPrice + finalPrice);

    return {
      ...priced,
      quantity: i.quantity,
      finalPrice,
    };
  });

  // 4️⃣ Recalculate breakdown
  const newItemsTotal = round2(order.priceBreakdown.itemsTotal + additionalItemsTotal);
  const newSaleDiscount = round2(
    order.priceBreakdown.saleDiscount + additionalSaleDiscount,
  );
  const newFinalTotal = round2(order.totalPrice + additionalFinalPrice);

  // 5️⃣ Update order
  const updatedOrder = await orderRepo.updateOrderWithItems(orderId, {
    newItems: newOrderItems,
    additionalFinalPrice,
    newItemsTotal,
    newSaleDiscount,
    newFinalTotal,
  });

  const formattedOrder = menuItemOrderFormatter(updatedOrder);
  emitOrderUpdate(updatedOrder, ["items"]);

  return { order: formattedOrder };
};

/**
 * Points actually credited for a menu order (#115) — what the guest received, so the
 * app does not re-estimate them later with a different tier / happy hour or with the
 * voucher draw-down counted as spend. Same shape as POST /loyalty/calculate-points.
 * null until the payment has been finalized and points written.
 */
const getOrderLoyaltyEarned = async (orderId) => {
  if (!mongoose.Types.ObjectId.isValid(String(orderId))) return null;
  const rows = await UnifiedWalletTransactions.find({
    domainType: "menuorders",
    // entityId is Mixed (no casting) — match it whether stored as ObjectId or string
    entityId: { $in: [new mongoose.Types.ObjectId(String(orderId)), String(orderId)] },
    type: "earn",
  })
    .select("walletType points")
    .lean();
  if (!rows.length) return null;
  const sum = (walletType) => rows.filter((r) => r.walletType === walletType).reduce((n, r) => n + Number(r.points?.total || 0), 0);
  const multiplierOf = (walletType) => rows.find((r) => r.walletType === walletType)?.points?.multiplier || 1;
  return {
    global: { earnedPoints: sum("globalWallet"), globalMultiplier: multiplierOf("globalWallet") },
    organizer: { earnedPoints: sum("companyLoyalty"), organizerMultiplier: multiplierOf("companyLoyalty") },
  };
};

// 2️⃣ Get order by ID
/**
 * @param {Function} [assertAccess] async (order) => void; throws 403 when the
 *   caller may not read this order. Runs before the owner's wallet is loaded.
 */
const getOrderDetails = async (orderId, timezone, assertAccess) => {
  let order = await orderRepo.getOrderById(orderId);
  if (!order) return null;
  if (assertAccess) await assertAccess(order);
  // The guest's user record can be gone (account removed outright): the order
  // still opens, just without the guest's wallet and reservation.
  const userID = order.user?._id || null;
  const organizationID = order.organization._id;

  const companyOrganizer = await getOrgCompanyOrganizer(organizationID);

  const wallet = userID
    ? await clubMemberRepo.getWallet(userID, companyOrganizer, null, { autoCreate: false })
    : null;
  const reservation = userID
    ? await getLatestUserReservations(userID, organizationID, 5)
    : null;

  let promoCode = null;
  if (reservation) {
    order.reservation = reservation;
  }
  let formattedOrder = menuItemOrderFormatter(order, timezone);
  if (wallet) {
    formattedOrder.loyaltyWallet = {
      levelTitle: wallet.level?.title,
      points: wallet.points,
      lifetimePoints: wallet.lifetimePoints,
    };
  }
  formattedOrder.loyaltyEarned = await getOrderLoyaltyEarned(order._id);
  // #130: the methods the venue has switched on, so the staff app offers only
  // those when the guest asks to change how they pay.
  const setting = await getSetttings({ organization: organizationID });
  formattedOrder.availablePaymentMethods = enabledMethodsFor(setting);
  return { order: formattedOrder };
};

// 3️⃣ Get all orders for user
const getUserOrders = async (userId, page, limit) => {
  // Pay now with automatic acceptance: the order exists only after a
  // successful payment (Legal §1, D-05). Until Monri captures it (or once it
  // expired unpaid) it is not listed in the guest's Wallet, same as on the
  // staff boards. The order screen still reads it by id while paying.
  let [orders, counts] = await Promise.all([
    orderRepo.getOrdersByUser(userId, page, limit, visibleOnOrderBoardMatch),
    orderRepo.getCounts({ user: userId, ...visibleOnOrderBoardMatch }),
  ]);
  let formattedOrders = orders.map((order) => menuItemOrderFormatter(order));

  let { pending, confirmed, completed, cancelled, totalFiltered } = counts;
  let meta = generateMeta(page, limit, totalFiltered);
  meta.counts = { pending, confirmed, completed, cancelled };
  return { orders: formattedOrders, meta };
};

// 4️⃣ Update order status (admin or automated)
const updateOrderStatus = async (orderId, status) => {
  let orderStatusUpdate = await orderRepo.updateOrderStatus(orderId, status);
  if (orderStatusUpdate) {
    emitOrderUpdate(orderStatusUpdate, ["status"]);
  }
  let formattedOrder = menuItemOrderFormatter(orderStatusUpdate);
  return { order: formattedOrder };
};

const cancelOrder = async (orderId) => {
  let order = await orderRepo.updateOrderStatus(orderId, "cancelled");
  if (order) {
    emitOrderUpdate(order, ["status", "cancellation"]);
  }
  let formattedOrder = menuItemOrderFormatter(order);
  return { order: formattedOrder };
};

module.exports = {
  // shared with Edit order (#129 / #130)
  assertPaymentMethodAllowed,
  buildPricedMenuItemSnapshot,
  buildOrderCombos,
  orderNeedsConfirmation,
  placeOrder,
  updateOrder,
  getOrderDetails,
  getUserOrders,
  updateOrderStatus,
  cancelOrder,
  addMoreItemsToOrder,
  placePreOrderMenuItemsWithReservation,
};
