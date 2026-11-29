const {
  sendUserNotifications,
} = require("../../../controllers/communicationController");
const { NotificationTypes } = require("@NotificationsModel");
const {
  getCheckedInStaffForOrganization,
} = require("../../../staff/organizations/organizationRepository");
const Orders = require("@OrdersModel");
const {
  staffNewOrderBodyKey,
  formatOrderAmount,
} = require("../../../commonModules/menuItemsAndOrders/orderNotificationCopy");

const staffOrderPushValues = async (order, formattedOrder) => {
  const orderId = formattedOrder?._id || order?._id;
  let orderNumber = order?.orderNumber || formattedOrder?.orderNumber || "";
  let total = formattedOrder?.totalPrice ?? order?.totalPrice;
  if (orderId && (!orderNumber || total == null)) {
    const fresh = await Orders.findById(orderId).select("orderNumber totalPrice").lean();
    orderNumber = orderNumber || fresh?.orderNumber || "";
    if (total == null) total = fresh?.totalPrice;
  }
  return {
    orderNumber: orderNumber || (orderId ? String(orderId).slice(-6).toUpperCase() : ""),
    amount: formatOrderAmount(total),
  };
};

/**
 * "New Order Placed" push to the staff checked in at the venue, once the order
 * is on the board: cash/instant orders when placed, card/Apple Pay orders once
 * paid. Staff audience: only the staff app shows it, and tapping it opens the
 * order there (objectId = order id, organization_id = venue).
 */
const notifyStaffNewOrder = async ({ order, formattedOrder, sender = null }) => {
  const organizationId = order?.organization?._id || order?.organization;
  if (!organizationId) return;

  const staffIds = await getCheckedInStaffForOrganization(organizationId);
  if (!staffIds.length) return;

  const { orderNumber, amount } = await staffOrderPushValues(order, formattedOrder);

  sendUserNotifications({
    recipientIds: staffIds,
    titleKey: "new_order_placed_title",
    bodyKey: staffNewOrderBodyKey(order.status),
    bodyValues: { orderNumber, amount },
    data: {
      type: NotificationTypes.NEW_MENU_ITEMS_ORDER,
      objectType: "menuorders",
      organization_id: organizationId.toString(),
      orderNumber,
      amount,
    },
    image:
      order.items?.[0]?.menuItemSnapShot?.image ||
      order.combos?.[0]?.items?.[0]?.menuItemSnapShot?.image ||
      "noimage",
    sender,
    objectId: formattedOrder?._id || order._id,
    audience: "staff",
  });
};

module.exports = { notifyStaffNewOrder };
