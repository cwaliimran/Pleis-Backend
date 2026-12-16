/**
 * Void voucher: manual redemption and partial deduction by code
 * (Requirement Set v13.13 #39; Legal_req_features_2 §2; Billko v2.9 §5.3).
 *
 * A reservation voucher (minimum spend prepayment) is spent outside the app, at the bar
 * or on the venue POS, and staff take that amount off it here. One action on two
 * surfaces: Order Management in the web admin and the staff app (staff with the In App
 * Ordering feature).
 *
 *   lookup   code → owner, original value, remaining balance, expiry (nothing deducted)
 *   deduct   amount > 0 and ≤ remaining; partial leaves it active (PARTIALLY_USED),
 *            the full remaining balance sets it used (USED, voucher.status "applied")
 *
 * Rules:
 *   - only the actor's own vouchers: another organizer's code answers voucher_not_found
 *     and shows no data;
 *   - unknown, expired, used, cancelled or forfeited codes cannot be deducted;
 *   - blocked while an open app order holds the voucher (the order is named);
 *   - the balance is written with a compare-and-set on usedAmount, so an app order and
 *     a deduction can never spend the same euro; expiry is checked again on submit;
 *   - every deduction is appended to voucher.deductions and the reservation's change
 *     log (actor, time, amount, balance after, venue) and the guest is notified;
 *   - not reversible here: a correction is a new deduction;
 *   - moves no money and writes no ledger row: the prepayment already paid out
 *     (Requirement Set #39 settlement note).
 */
const mongoose = require("mongoose");
const moment = require("moment-timezone");

const VENUE_TZ = "Europe/Zagreb";
const OPEN_ORDER_EXCLUDED = ["completed", "cancelled", "rejected", "refunded", "expired"];
const cents = (v) => Math.round((Number(v) || 0) * 100);
const euros = (c) => Math.round(c) / 100;

function fail(code, statusCode = 409, data = null) {
  const err = new Error(code);
  err.statusCode = statusCode;
  if (data) err.data = data;
  return err;
}

const normalizeCode = (code) => String(code || "").trim().toUpperCase();

/** End of the reservation window: the last slot's end, else the end of the reservation day. */
function expiryOf(reservation) {
  const slots = reservation?.timingSlots?.dateTimeSlots || [];
  let latest = null;
  for (const day of slots) {
    for (const t of day.timeSlots || []) {
      if (t?.endTime && (!latest || new Date(t.endTime) > latest)) latest = new Date(t.endTime);
    }
    if (day?.date) {
      const endOfDay = moment.tz(moment.utc(day.date).format("YYYY-MM-DD"), VENUE_TZ).endOf("day").toDate();
      if (!latest || endOfDay > latest) latest = endOfDay;
    }
  }
  return latest;
}

/** ISSUED / PARTIALLY_USED / USED / EXPIRED / CANCELLED / FORFEITED (Requirement Set #39). */
function statusOf(reservation, now = new Date()) {
  const v = reservation?.voucher || {};
  if (v.status === "applied") return "USED";
  if (v.status === "cancelled") return "CANCELLED";
  if (v.status === "forfeited") return "FORFEITED";
  if (v.status === "expired") return "EXPIRED";
  if (v.status !== "pending") return null;
  const exp = expiryOf(reservation);
  if (exp && exp < now) return "EXPIRED";
  return cents(v.usedAmount) > 0 ? "PARTIALLY_USED" : "ISSUED";
}

/**
 * Who may act on which vouchers. Admin: all. Organizer (and a manager acting for it):
 * its Company's. Staff: the venues where they have the In App Ordering feature.
 */
async function scopeOf(user) {
  const type = user?.userType || user?.accountState?.userType;
  if (type === "admin") return { all: true };
  if (type === "organizer" || type === "manager") return { companyId: String(user._id) };
  if (type === "staff") {
    const Organizations = require("@OrganizationModel");
    const orgs = await Organizations.find({
      status: { $ne: "deleted" },
      staff: { $elemMatch: { user: user._id, featuresAccess: "inAppOrdering" } },
    })
      .select("_id")
      .lean();
    return { organizationIds: orgs.map((o) => String(o._id)) };
  }
  return { none: true };
}

function inScope(scope, reservation) {
  if (scope.all) return true;
  if (scope.companyId) return String(reservation.companyOrganizer || "") === scope.companyId;
  if (scope.organizationIds) return scope.organizationIds.includes(String(reservation.organizationId || ""));
  return false;
}

async function findInScope(code, user) {
  const normalized = normalizeCode(code);
  if (!normalized) throw fail("voucher_code_required", 400);
  const { UserReservations } = require("@UserReservationsModel");
  const reservation = await UserReservations.findOne({ "voucher.code": normalized })
    .select("bookingId userId firstName lastName email organizationId companyOrganizer timingSlots voucher status amount")
    .lean();
  // Another organizer's voucher answers like an unknown code: no data is shown.
  if (!reservation || !(Number(reservation.voucher?.discountAmount) > 0) || !inScope(await scopeOf(user), reservation)) {
    throw fail("voucher_not_found", 404);
  }
  return reservation;
}

/** An unfinished app order that spent part of this voucher holds it. */
async function openOrderOf(reservationId) {
  const MenuOrders = require("@OrdersModel");
  return MenuOrders.findOne({
    reservation: reservationId,
    status: { $nin: OPEN_ORDER_EXCLUDED },
    "priceBreakdown.voucherDiscount": { $gt: 0 },
  })
    .select("orderNumber status")
    .lean();
}

async function viewOf(reservation) {
  const v = reservation.voucher || {};
  const total = cents(v.discountAmount);
  const used = Math.min(cents(v.usedAmount), total);
  const Organizations = require("@OrganizationModel");
  const [venue, owner, held] = await Promise.all([
    Organizations.findById(reservation.organizationId).select("basicInfo.name").lean(),
    reservation.userId
      ? mongoose.model("User").findById(reservation.userId).select("firstName lastName username email").lean()
      : null,
    openOrderOf(reservation._id),
  ]);
  const name =
    [reservation.firstName, reservation.lastName].filter(Boolean).join(" ") ||
    [owner?.firstName, owner?.lastName].filter(Boolean).join(" ") ||
    owner?.username ||
    "Guest";
  const exp = expiryOf(reservation);
  return {
    code: v.code,
    status: statusOf(reservation),
    owner: { name, email: reservation.email || owner?.email || null },
    originalValue: euros(total),
    usedAmount: euros(used),
    remainingBalance: euros(total - used),
    expiresAt: exp ? exp.toISOString() : null,
    reservation: {
      id: String(reservation._id),
      bookingId: reservation.bookingId || null,
      status: reservation.status,
      venue: venue?.basicInfo?.name || null,
    },
    heldByOrder: held ? { id: String(held._id), orderNumber: held.orderNumber || String(held._id), status: held.status } : null,
    deductions: (v.deductions || []).map((d) => ({
      amount: d.amount,
      balanceAfter: d.balanceAfter,
      byName: d.byName,
      role: d.role,
      via: d.via,
      at: d.at,
    })),
  };
}

async function lookupVoucher({ code, user }) {
  return viewOf(await findInScope(code, user));
}

function actorOf(user, via) {
  const name = [user?.firstName, user?.lastName].filter(Boolean).join(" ") || user?.username || user?.email || "";
  const role = user?.originalUserId ? "manager" : user?.userType || user?.accountState?.userType || "";
  return { by: user?._id || null, byName: name, role, via: via === "mobile_staff_app" ? "mobile_staff_app" : "web_admin_app" };
}

/**
 * Deduct `amount` (euros) from the voucher with `code`. Returns the voucher view after
 * the deduction plus { deducted }.
 */
async function deductVoucher({ code, amount, user, via = "web_admin_app" }) {
  const amountCents = cents(amount);
  if (!(amountCents > 0) || !Number.isFinite(Number(amount))) throw fail("voucher_amount_invalid", 400);

  const reservation = await findInScope(code, user);
  const status = statusOf(reservation);
  if (status === "EXPIRED") throw fail("voucher_expired");
  if (status === "USED") throw fail("voucher_already_used");
  if (status === "CANCELLED" || status === "FORFEITED" || !status) throw fail("voucher_not_active");

  const total = cents(reservation.voucher.discountAmount);
  const used = cents(reservation.voucher.usedAmount);
  const remaining = Math.max(total - used, 0);
  if (amountCents > remaining) throw fail("voucher_amount_exceeds_balance", 409, { remainingBalance: euros(remaining) });

  const held = await openOrderOf(reservation._id);
  if (held) {
    throw fail("voucher_held_by_order", 409, { orderNumber: held.orderNumber || String(held._id), orderId: String(held._id) });
  }

  const newUsed = used + amountCents;
  const balanceAfter = total - newUsed;
  const now = new Date();
  const actor = actorOf(user, via);
  // The same compare-and-set as consumeReservationVoucher: the balance cannot change
  // between the check above and this write (an app order or a second deduction).
  const usedFilter =
    used === 0
      ? { $or: [{ "voucher.usedAmount": 0 }, { "voucher.usedAmount": null }, { "voucher.usedAmount": { $exists: false } }] }
      : { "voucher.usedAmount": euros(used) };
  const { UserReservations } = require("@UserReservationsModel");
  const updated = await UserReservations.findOneAndUpdate(
    { _id: reservation._id, "voucher.status": "pending", ...usedFilter },
    {
      $set: {
        "voucher.usedAmount": euros(newUsed),
        "voucher.status": balanceAfter === 0 ? "applied" : "pending",
      },
      $push: {
        "voucher.deductions": {
          amount: euros(amountCents),
          balanceAfter: euros(balanceAfter),
          ...actor,
          venue: reservation.organizationId || null,
          at: now,
        },
        reservationChanges: {
          changedBy: actor.by,
          action: "voucherDeducted",
          oldValue: euros(remaining).toFixed(2),
          newValue: euros(balanceAfter).toFixed(2),
          reason: `Voucher ${reservation.voucher.code}: €${euros(amountCents).toFixed(2)} deducted${actor.byName ? ` by ${actor.byName}` : ""}`,
          createdAt: now,
        },
      },
    },
    { new: true },
  ).lean();
  if (!updated) throw fail("voucher_balance_changed");

  // The guest is told on every deduction; a failed push never undoes it.
  try {
    const { sendReservationNotification } = require("../../controllers/notificationHelper/reservationNotificationService");
    await sendReservationNotification({
      reservationId: updated._id,
      action: "RESERVATION_VOUCHER_DEDUCTED",
      context: { deducted: euros(amountCents).toFixed(2), remaining: euros(balanceAfter).toFixed(2) },
    });
  } catch (err) {
    console.error(`[voucher] notification ${updated._id}:`, err.message);
  }

  return { ...(await viewOf(updated)), deducted: euros(amountCents) };
}

module.exports = { lookupVoucher, deductVoucher, statusOf, expiryOf, normalizeCode };
