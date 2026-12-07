/**
 * Close menu orders still unpaid when the venue closes (Pleis decision of 07.12.2026:
 * an order waiting for payment must not stay open for ever; at the latest it ends at
 * the venue's closing time of the day it was placed).
 *
 * Deadline of an order: the closing time of the venue on the local day the order
 * was placed (operatingHours, Europe/Zagreb). No hours that day, a closed day, or an
 * order placed after closing: the end of that local day, and never less than
 * MIN_OPEN_MS after the order was placed.
 *
 * At the deadline, for orders shown to staff (pay-now orders still hidden from staff
 * keep their own 10-minute limit in unpaidOrderExpiryService.js):
 *   not delivered yet (pending / confirmed / sent / ready) → status expired, the
 *       reservation voucher it drew is given back, guest notified, boards updated
 *   delivered and payable in the app (card, Apple Pay, Google Pay) → payment
 *       unpaidClosed (a walk-away, as staff's Mark as Unpaid)
 *   delivered and paid at the venue (cash, terminal, other) → left to staff: Pleis
 *       does not collect that money
 * An open Monri attempt is checked first; a captured one is never closed.
 */
const mongoose = require("mongoose");
const moment = require("moment-timezone");
const MenuOrders = require("@OrdersModel");
const MonriTransaction = require("../paymentsIntegrations/monri/MonriTransaction");
const monriRepository = require("../paymentsIntegrations/monri/monriRepository");
const { reconcileOne, isMonriBadResponse } = require("../paymentsIntegrations/monri/monriReconcileService");
const { releaseOrderVoucher } = require("./orderVoucherRelease");

const VENUE_TZ = process.env.VENUE_DEFAULT_TIMEZONE || "Europe/Zagreb";
const MIN_OPEN_MS = 60 * 60 * 1000;
const BATCH = 100;
const MAX_MONRI_LOOKUPS = 5;
const IN_APP_METHODS = ["card", "applePay", "googlePay"];
const NOT_DELIVERED = ["pendingPayment", "pending", "confirmed", "sent", "ready"];
const DELIVERED = ["delivered", "completed"];

/** Closing instant of the venue for the local day of `placedAt`, or null. */
function closingTimeFor(operatingHours, placedAt, timezone = VENUE_TZ) {
  const local = moment(placedAt).tz(timezone);
  const day = operatingHours?.[local.format("dddd").toLowerCase()];
  if (!day || day.isOpen === false || day.to == null) return null;
  // `to` / `from` are UTC minutes of that local day.
  const utcDay = local.clone().utc().startOf("day");
  let closing = utcDay.clone().add(Number(day.to), "minutes");
  // The UTC date of a local day can differ by one: keep the closing on the order's local day.
  if (closing.clone().tz(timezone).format("YYYY-MM-DD") !== local.format("YYYY-MM-DD")) {
    closing = closing.clone().add(closing.isBefore(local) ? 1 : -1, "day");
  }
  // Overnight hours (closes after midnight): the closing is on the next day.
  if (day.from != null && Number(day.to) < Number(day.from)) closing.add(1, "day");
  return closing.toDate();
}

function deadlineFor(order, operatingHours, timezone = VENUE_TZ) {
  const placedAt = new Date(order.createdAt);
  const closing = closingTimeFor(operatingHours, placedAt, timezone);
  const endOfDay = moment(placedAt).tz(timezone).endOf("day").toDate();
  let deadline = closing && closing > placedAt ? closing : endOfDay;
  const floor = new Date(placedAt.getTime() + MIN_OPEN_MS);
  if (deadline < floor) deadline = floor;
  return deadline;
}

/** Monri: is money in (or still being decided) for this order? */
async function monriState(orderId, budget) {
  const tx = await MonriTransaction.findOne({ orderNumber: String(orderId) }).lean();
  if (!tx) return "none";
  if (tx.status === "paid" || tx.status === "refunded") return "captured";
  if (tx.status !== "pending") return "none";
  if (budget.lookups >= MAX_MONRI_LOOKUPS) return "unknown";
  budget.lookups += 1;
  try {
    const outcome = await reconcileOne(tx);
    await monriRepository.markReconcileAttempt(String(orderId));
    if (outcome === "fulfilled") return "captured";
    if (outcome === "pending" || outcome === "declined") return "none";
    return "unknown";
  } catch (err) {
    if (isMonriBadResponse(err)) budget.lookups = MAX_MONRI_LOOKUPS;
    return "unknown";
  }
}

const REASON = "Not paid before the venue closed";

async function expireAtClosing(order, now) {
  const session = await mongoose.startSession();
  let expired = null;
  try {
    await session.withTransaction(async () => {
      expired = await MenuOrders.findOneAndUpdate(
        { _id: order._id, paymentStatus: "pending", status: { $in: NOT_DELIVERED } },
        {
          $set: { status: "expired", lockUntil: null, reasonForCancellation: REASON },
          $push: { updateHistory: { updatedAt: now, updatedBy: null, updateData: { status: "expired", by: "system", reason: REASON } } },
        },
        { session, new: true },
      );
      if (expired) await releaseOrderVoucher({ order: expired, session });
    });
  } finally {
    session.endSession();
  }
  if (!expired) return null;
  await monriRepository
    .syncMonriTransactionStatus(String(order._id), "cancelled")
    .catch((err) => console.error("[order-closing] monri sync:", err.message));
  try {
    const { emitOrderUpdate } = require("@socketIo/orders/orderSocketEmitter");
    emitOrderUpdate(expired, ["status", "cancellation"]);
  } catch (err) {
    console.error("[order-closing] socket:", err.message);
  }
  try {
    const { sendMenuOrderNotification } = require("../../controllers/notificationHelper/menuOrderNotificationService");
    await sendMenuOrderNotification({ orderId: expired._id, action: "MENU_ORDER_CANCELLED" });
  } catch (err) {
    console.error("[order-closing] guest notice:", err.message);
  }
  return expired;
}

async function closeWalkAway(order, now) {
  const closed = await MenuOrders.findOneAndUpdate(
    { _id: order._id, paymentStatus: "pending", status: { $in: DELIVERED } },
    {
      $set: { paymentStatus: "unpaidClosed", lockUntil: null },
      $push: {
        updateHistory: { updatedAt: now, updatedBy: null, updateData: { paymentStatus: "unpaidClosed", by: "system", reason: REASON } },
      },
    },
    { new: true },
  ).lean();
  if (closed) {
    try {
      const { emitOrderUpdate } = require("@socketIo/orders/orderSocketEmitter");
      emitOrderUpdate(closed, ["payment"]);
    } catch (err) {
      console.error("[order-closing] socket:", err.message);
    }
  }
  return closed;
}

/** Cron entry. `match` narrows the scan (scripts / tests). */
async function closeUnpaidOrdersAfterClosing({ now = new Date(), match = {}, dryRun = false } = {}) {
  const orders = await MenuOrders.find({
    ...match,
    hideUntilPaid: { $ne: true },
    paymentStatus: "pending",
    status: { $in: [...NOT_DELIVERED, ...DELIVERED] },
    createdAt: { $lt: new Date(now.getTime() - MIN_OPEN_MS) },
  })
    .select("_id orderNumber status paymentMethod organization createdAt user")
    .sort({ createdAt: 1 })
    .limit(BATCH)
    .lean();

  const summary = { scanned: orders.length, expired: 0, walkAway: 0, notYet: 0, payAtVenue: 0, captured: 0, unknown: 0, errors: 0, plan: [] };
  if (!orders.length) return summary;

  require("../organizations/Organization");
  const Organizations = mongoose.model("Organizations");
  const orgIds = [...new Set(orders.map((o) => String(o.organization)).filter(Boolean))];
  const orgs = await Organizations.find({ _id: { $in: orgIds } }).select("operatingHours location").lean();
  const hoursOf = new Map(orgs.map((o) => [String(o._id), o]));
  const budget = { lookups: 0 };

  for (const order of orders) {
    try {
      const org = hoursOf.get(String(order.organization));
      const deadline = deadlineFor(order, org?.operatingHours, org?.location?.timezone || VENUE_TZ);
      if (now < deadline) {
        summary.notYet += 1;
        continue;
      }
      const delivered = DELIVERED.includes(order.status);
      if (delivered && !IN_APP_METHODS.includes(order.paymentMethod)) {
        summary.payAtVenue += 1;
        continue;
      }
      const action = delivered ? "walk_away" : "expire";
      if (dryRun) {
        summary.plan.push({ orderNumber: order.orderNumber, status: order.status, method: order.paymentMethod, deadline, action });
        continue;
      }
      const monri = await monriState(order._id, budget);
      if (monri === "captured") {
        summary.captured += 1;
        continue;
      }
      if (monri === "unknown") {
        summary.unknown += 1;
        continue;
      }
      if (delivered) {
        if (await closeWalkAway(order, now)) summary.walkAway += 1;
      } else if (await expireAtClosing(order, now)) {
        summary.expired += 1;
      }
    } catch (err) {
      summary.errors += 1;
      console.error(`[order-closing] ${order.orderNumber || order._id}:`, err.message);
    }
  }
  if (summary.expired || summary.walkAway || summary.errors) {
    console.log("[order-closing]", JSON.stringify({ ...summary, plan: undefined }));
  }
  return summary;
}

module.exports = { closeUnpaidOrdersAfterClosing, closingTimeFor, deadlineFor };
