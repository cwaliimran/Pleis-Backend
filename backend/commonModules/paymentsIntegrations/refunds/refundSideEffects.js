/**
 * What happens after Monri approves a refund (plan 02-refunds §2.3). Each
 * effect runs once per attempt: it is claimed in attempt.sideEffects.<name>
 * before it runs, records its result there, and releases the claim on an
 * error so a later run (runSideEffects again) can retry it. One failing effect
 * never stops the others; the money is already back with the guest.
 *
 * Order matters: the module records release the voucher first, and the email
 * shows the amount that actually went back to it.
 */
const mongoose = require("mongoose");
const RefundAttempt = require("./RefundAttempt.model");
const PaymentLedgerEntry = require("../ledger/PaymentLedgerEntry.model");

const LOYALTY_DOMAIN = { ORDERING: "menuorders", RESERVATION: "userreservations", TICKETING: "ticketingorders" };
const VOUCHER_RESOLUTION = {
  reservation_cancelled_in_window: "guest_cancel_in_window",
  reservation_cancelled_by_organizer: "organizer_cancel",
};

const euros = (cents) => (Number(cents || 0) / 100).toFixed(2);

async function claim(attemptId, name) {
  const res = await RefundAttempt.updateOne(
    { _id: attemptId, [`sideEffects.${name}`]: { $exists: false } },
    { $set: { [`sideEffects.${name}`]: { startedAt: new Date() } } },
  );
  return res.modifiedCount === 1;
}

async function finish(attemptId, name, result = {}) {
  await RefundAttempt.updateOne(
    { _id: attemptId },
    { $set: { [`sideEffects.${name}`]: { ...result, doneAt: new Date() } } },
  );
}

async function release(attemptId, name, err) {
  console.error(`[refund] side effect ${name} of ${attemptId}:`, err.message);
  await RefundAttempt.updateOne(
    { _id: attemptId },
    {
      $unset: { [`sideEffects.${name}`]: "" },
      $push: { "sideEffects.errors": { name, message: err.message, at: new Date() } },
    },
  );
}

/** Run one effect once. A done effect returns its stored result. */
async function once(attempt, name, fn) {
  if (!(await claim(attempt._id, name))) {
    const current = await RefundAttempt.findById(attempt._id).select("sideEffects").lean();
    return current?.sideEffects?.[name] || null;
  }
  try {
    const result = (await fn()) || {};
    await finish(attempt._id, name, result);
    return result;
  } catch (err) {
    await release(attempt._id, name, err);
    return null;
  }
}

/* ------------------------------------------------------------ records */

function historyEntry(attempt, refundNumber) {
  const a = attempt.amounts || {};
  return {
    updatedAt: attempt.approvedAt || new Date(),
    updatedBy: attempt.actor?.userId || null,
    updateData: {
      refund: {
        number: refundNumber,
        reasonCode: attempt.reasonCode,
        causedBy: attempt.causedBy,
        mode: attempt.mode,
        closes: Boolean(a.closes),
        baseCents: a.baseCents,
        cardCents: a.cardCents,
        voucherReleasedCents: a.voucherReleasedCents,
        note: attempt.note || "",
        byName: attempt.actor?.name || "",
        byRole: attempt.actor?.role || "system",
        via: attempt.actor?.via || attempt.source || null,
      },
    },
  };
}

async function recordOrdering(attempt) {
  const MenuOrders = require("@OrdersModel");
  const { releaseOrderVoucher } = require("../../menuItemsAndOrders/orderVoucherRelease");
  const closes = Boolean(attempt.amounts?.closes);
  let voucherReturnedCents = 0;
  let voucherCode = "";

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const order = await MenuOrders.findById(attempt.orderId).session(session).lean();
      if (!order) throw new Error("order_not_found");
      const $set = {};
      if (closes) {
        if (Number(attempt.amounts?.voucherReleasedCents) > 0) {
          const released = await releaseOrderVoucher({ order, session });
          voucherReturnedCents = Math.round(Number(released || 0) * 100);
        }
        const cardTotal = await approvedCardCents(attempt.originalEntryId, session);
        Object.assign($set, {
          paymentStatus: "refunded",
          "refund.status": "refunded",
          "refund.reasonCode": attempt.reasonCode,
          "refund.channel": attempt.channel,
          "refund.amountCents": cardTotal,
          "refund.voucherReleased": voucherReturnedCents / 100,
          "refund.requestedBy": attempt.actor?.userId || null,
          "refund.requestedAt": attempt.createdAt,
          "refund.refundedAt": attempt.approvedAt || new Date(),
          "refund.monriResponse": attempt.monri?.response || null,
          "refund.lastError": null,
          "refund.nextRetryAt": null,
        });
      }
      // An order whose refund field is null cannot take dotted paths: set it whole.
      if (closes && (order.refund === null || typeof order.refund !== "object")) {
        const refund = {};
        for (const [k, v] of Object.entries($set)) {
          if (k.startsWith("refund.")) {
            refund[k.slice(7)] = v;
            delete $set[k];
          }
        }
        $set.refund = refund;
      }
      await MenuOrders.updateOne(
        { _id: order._id },
        { ...(closes ? { $set } : {}), $push: { updateHistory: historyEntry(attempt, attempt.refundNumber) } },
        { session },
      );
      if (order.reservation && voucherReturnedCents > 0) {
        const { UserReservations } = require("@UserReservationsModel");
        const r = await UserReservations.findById(order.reservation).select("voucher.code").session(session).lean();
        voucherCode = r?.voucher?.code || "";
      }
    });
  } finally {
    session.endSession();
  }
  return { closes, voucherReturnedCents, voucherCode };
}

async function approvedCardCents(originalEntryId, session) {
  const rows = await RefundAttempt.find({ originalEntryId, status: "approved", channel: "monri" })
    .select("amounts.cardCents")
    .session(session || null)
    .lean();
  return rows.reduce((n, r) => n + Number(r.amounts?.cardCents || 0), 0);
}

async function recordReservation(attempt) {
  const { UserReservations } = require("@UserReservationsModel");
  const reservation = await UserReservations.findById(attempt.orderId).select("paymentDetails voucher status").lean();
  if (!reservation) throw new Error("reservation_not_found");
  const liveVoucher = reservation.voucher?.code && ["pending", "applied", null, undefined].includes(reservation.voucher?.status);
  await UserReservations.updateOne(
    { _id: reservation._id },
    {
      $set: {
        "paymentDetails.paymentStatus": "refunded",
        ...(liveVoucher
          ? {
              "voucher.status": "cancelled",
              "voucher.resolutionReason": VOUCHER_RESOLUTION[attempt.reasonCode] || attempt.reasonCode,
            }
          : {}),
      },
      $push: {
        reservationChanges: {
          changedBy: attempt.actor?.userId || null,
          action: "refundProcessed",
          oldValue: reservation.paymentDetails?.paymentStatus || "paid",
          newValue: "refunded",
          reason: `${attempt.refundNumber} ${attempt.reasonCode}`.trim(),
          createdAt: attempt.approvedAt || new Date(),
        },
      },
    },
  );
  // Refunded as an organizer cancellation (the dialog, or the cancel action): the
  // reservation is cancelled too, and the penalty row is written once.
  let reservationCancelled = false;
  let penaltyEntryId = null;
  if (attempt.reasonCode === "reservation_cancelled_by_organizer") {
    const now = attempt.approvedAt || new Date();
    const cancelled = await UserReservations.findOneAndUpdate(
      { _id: reservation._id, status: { $in: ["confirmed", "pendingPayment", "needsConfirmation"] } },
      {
        $set: { status: "cancelled" },
        $push: {
          reservationChanges: {
            changedBy: attempt.actor?.userId || null,
            action: "reservationStatusChanged",
            oldValue: reservation.status,
            newValue: "cancelled",
            reason: `Cancelled by the organizer with refund ${attempt.refundNumber || ""}`.trim(),
            createdAt: now,
          },
        },
      },
      { new: true },
    ).lean();
    reservationCancelled = Boolean(cancelled);
    const full = await UserReservations.findById(reservation._id).select("organizationId companyOrganizer userId").lean();
    const prepaidEntry = await PaymentLedgerEntry.findById(attempt.originalEntryId).lean();
    const { recordReservationCancelPenalty } = require("./refundEngine");
    const penalty = await recordReservationCancelPenalty({ reservation: full, prepaidEntry, actor: attempt.actor || {} });
    penaltyEntryId = penalty?._id || null;
    if (penaltyEntryId) await RefundAttempt.updateOne({ _id: attempt._id }, { $set: { penaltyEntryId } });
  }
  return { closes: true, voucherCancelled: Boolean(liveVoucher), reservationCancelled, penaltyEntryId };
}

async function recordTicketing(attempt) {
  const { TicketingOrders } = require("@TicketingOrdersModel");
  const { TicketingBookings } = require("../../bookings/ticketings/TicketingBookings");
  const closes = Boolean(attempt.amounts?.closes);
  // Per ticket (items): the picked tickets. A closing refund: every ticket not refunded yet.
  const picked = (attempt.items || []).map((it) => it.lineId).filter((id) => mongoose.isValidObjectId(id));
  const scopes = [];
  if (picked.length) scopes.push({ _id: { $in: picked.map((id) => new mongoose.Types.ObjectId(String(id))) } });
  if (closes) scopes.push({ "refund.number": { $in: [null] } });
  if (!scopes.length) return { closes, bookingsCancelled: 0 };
  const base = { order: attempt.orderId, $or: scopes };
  await TicketingBookings.updateMany(
    { ...base, "refund.attemptId": { $in: [null] } },
    { $set: { "refund.number": attempt.refundNumber || null, "refund.attemptId": attempt._id, "refund.refundedAt": attempt.approvedAt || new Date() } },
  );
  // QR invalid at once: a cancelled booking does not scan. A used ticket keeps its scan history.
  const res = await TicketingBookings.updateMany(
    { order: attempt.orderId, "refund.attemptId": attempt._id, status: { $in: ["pending", "valid"] } },
    { $set: { status: "cancelled" } },
  );
  if (closes) {
    await TicketingOrders.updateOne({ _id: attempt.orderId }, { $set: { "paymentDetails.paymentStatus": "refunded" } });
  }
  return { closes, bookingsCancelled: res.modifiedCount };
}

/* ------------------------------------------------------------ loyalty */

/**
 * Points earned on the refunded part come back off the wallets (decided
 * 2026-12-07: proportional to C / captured; the closing refund takes the rest).
 * Points the guest has already spent cannot go below zero: what could not be
 * reversed is recorded as `short` for operations.
 */
async function reverseLoyalty(attempt, original) {
  const domainType = LOYALTY_DOMAIN[original.module];
  if (!domainType || !original.user) return { skipped: "no_loyalty_domain" };
  const { UnifiedWalletTransactions } = require("@UnifiedWalletTransactionsModel");
  const earned = await UnifiedWalletTransactions.aggregate([
    { $match: { entityId: new mongoose.Types.ObjectId(String(original.orderId)), domainType, type: "earn" } },
    { $group: { _id: "$walletType", total: { $sum: "$points.total" }, companyOrganizer: { $first: "$companyOrganizer" }, organization: { $first: "$organization" } } },
  ]);
  if (!earned.length) return { skipped: "nothing_earned" };

  const earlier = await RefundAttempt.find({
    originalEntryId: original._id,
    status: "approved",
    _id: { $ne: attempt._id },
  })
    .select("sideEffects.loyalty")
    .lean();
  const already = (wallet) => earlier.reduce((n, e) => n + Number(e.sideEffects?.loyalty?.[wallet]?.reversed || 0), 0);

  const captured = Number(original.capturedCents ?? original.amountCents ?? 0);
  const share = captured > 0 ? Number(attempt.amounts?.baseCents || 0) / captured : 1;
  const { createTransactionService } = require("../../../app/userWalletService/transactions/services/unifiedTransactionsService");
  const result = {};

  for (const row of earned) {
    const wallet = row._id; // companyLoyalty | globalWallet
    const left = Math.max(0, Number(row.total || 0) - already(wallet));
    const target = attempt.amounts?.closes ? left : Math.min(left, Math.round(Number(row.total || 0) * share));
    if (target <= 0) {
      result[wallet] = { reversed: 0 };
      continue;
    }
    const points = { base: -target, multiplier: 1, total: -target };
    const trx = await createTransactionService({
      user: original.user,
      companyOrganizer: row.companyOrganizer || original.companyOrganizer,
      organization: row.organization || original.organization,
      type: "adjustment",
      domainType,
      entityId: original.orderId,
      allowNegative: false,
      description: `Refund ${attempt.refundNumber}`,
      ...(wallet === "companyLoyalty" ? { companyPoints: points } : { globalPoints: points }),
    }).catch((err) => ({ success: false, message: err.message }));
    result[wallet] = trx?.success && trx.data?.length
      ? { reversed: target }
      : { reversed: 0, short: target, message: trx?.message || "not_reversed" };
  }
  return result;
}

/* ------------------------------------------------------- confirmation */

/** The original confirmation is cancelled once the purchase is fully refunded (partials: phase 4). */
async function cancelConfirmation(attempt, ctx) {
  if (!attempt.amounts?.closes) return { skipped: "partial_phase_4" };
  const PaymentConfirmation = require("../../fiscalDocuments/models/PaymentConfirmation.model");
  const { issueCancellationConfirmation } = require("../../fiscalDocuments/confirmation/generator");
  const original = await PaymentConfirmation.findOne({
    orderId: attempt.orderId,
    $or: [{ cancelsConfirmationId: null }, { cancelsConfirmationId: { $exists: false } }],
  });
  if (!original) return { skipped: "no_confirmation" };
  const cancel = await issueCancellationConfirmation(original, {
    transactionId: attempt.monri?.refundId || undefined,
    organizerLegalName: ctx.organizerLegalName,
    organizerVenueName: ctx.organizerVenueName,
    skipEmail: true,
  });
  return { confirmationNumber: cancel?.confirmationNumber || null };
}

/* ------------------------------------------------------ notifications */

async function notify(attempt) {
  const a = attempt.amounts || {};
  if (attempt.module === "ORDERING") {
    const MenuOrders = require("@OrdersModel");
    const { emitRefundUpdate } = require("../../menuItemsAndOrders/orderRefundService");
    const { sendMenuOrderNotification } = require("../../../controllers/notificationHelper/menuOrderNotificationService");
    const order = await MenuOrders.findById(attempt.orderId).lean();
    if (order) emitRefundUpdate(order);
    await sendMenuOrderNotification({
      orderId: attempt.orderId,
      action: a.closes ? "MENU_ORDER_REFUNDED" : "MENU_ORDER_PARTIALLY_REFUNDED",
      values: { amount: euros(Number(a.guestGetsCents || 0)) },
    });
    return { sent: true };
  }
  if (attempt.module === "RESERVATION") {
    const { sendReservationNotification } = require("../../../controllers/notificationHelper/reservationNotificationService");
    await sendReservationNotification({
      reservationId: attempt.orderId,
      action: "RESERVATION_REFUNDED",
      context: { refundAmount: euros(a.guestGetsCents) },
    });
    return { sent: true };
  }
  // Ticketing push comes with the ticket storno (phase 5); the refund email is sent.
  return { skipped: `no_push_${String(attempt.module).toLowerCase()}` };
}

/* ------------------------------------------------------------ context */

async function emailContext(attempt, original, recordResult) {
  const PaymentConfirmation = require("../../fiscalDocuments/models/PaymentConfirmation.model");
  const { getOrganizerParty } = require("../billko/billkoCredentials");
  const confirmation = await PaymentConfirmation.findOne({
    orderId: attempt.orderId,
    $or: [{ cancelsConfirmationId: null }, { cancelsConfirmationId: { $exists: false } }],
  })
    .sort({ issuedAt: 1 })
    .lean();
  require("../../organizations/Organization");
  const organization = original.organization
    ? await mongoose.model("Organizations").findById(original.organization).select("basicInfo location creator").lean()
    : null;
  const party = await getOrganizerParty(original.companyOrganizer || organization?.creator, organization).catch(() => ({}));
  let customer = null;
  if (!confirmation && original.user) {
    const { resolveCustomerEmail } = require("../../fiscalDocuments/invoice/pdf");
    const { email, language } = await resolveCustomerEmail(original.user);
    customer = { email, language };
  }
  let orderReference = confirmation?.orderReference || "";
  if (!orderReference && original.module === "ORDERING") {
    const o = await require("@OrdersModel").findById(original.orderId).select("orderNumber").lean();
    orderReference = o?.orderNumber || "";
  }
  if (!orderReference && original.module === "RESERVATION") {
    const { UserReservations } = require("@UserReservationsModel");
    const r = await UserReservations.findById(original.orderId).select("bookingId").lean();
    orderReference = r?.bookingId || "";
  }
  return {
    confirmation,
    customer,
    orderReference,
    organizerLegalName: party?.companyName || organization?.basicInfo?.name || "",
    organizerVenueName: party?.venueName || organization?.basicInfo?.name || "",
    voucherReturnedCents: recordResult?.voucherReturnedCents ?? attempt.amounts?.voucherReleasedCents ?? 0,
    voucherCode: recordResult?.voucherCode || "",
  };
}

/* ---------------------------------------------------------------- run */

async function runSideEffects(attemptOrId) {
  const attempt =
    typeof attemptOrId === "object" && attemptOrId?._id
      ? attemptOrId
      : await RefundAttempt.findById(attemptOrId).lean();
  if (!attempt || attempt.status !== "approved") return null;
  const original = await PaymentLedgerEntry.findById(attempt.originalEntryId).lean();
  if (!original) return null;

  // Refund of an extra / mismatched capture (mismatchedCapture.js): the order itself
  // stands (or was never fulfilled), so only the refund email goes out.
  if (String(original.entryKey || "").startsWith("extra_capture:")) {
    const ctx = await emailContext(attempt, original, null);
    await once(attempt, "email", async () => {
      const { sendRefundEmail } = require("./refundEmail");
      const res = await sendRefundEmail({ attempt, original, ctx });
      if (res.error) throw new Error(res.error);
      return res;
    });
    return RefundAttempt.findById(attempt._id).select("sideEffects").lean();
  }

  const recorders = { ORDERING: recordOrdering, RESERVATION: recordReservation, TICKETING: recordTicketing };
  const record = recorders[attempt.module]
    ? await once(attempt, "record", () => recorders[attempt.module](attempt))
    : null;
  await once(attempt, "loyalty", () => reverseLoyalty(attempt, original));
  const ctx = await emailContext(attempt, original, record);
  await once(attempt, "confirmation", () => cancelConfirmation(attempt, ctx));
  // A chargeback was decided by the guest's bank: no push and no refund email from Pleis.
  if (attempt.channel === "chargeback") return RefundAttempt.findById(attempt._id).select("sideEffects").lean();
  await once(attempt, "notify", () => notify(attempt));
  await once(attempt, "email", async () => {
    const { sendRefundEmail } = require("./refundEmail");
    const res = await sendRefundEmail({ attempt, original, ctx });
    if (res.error) throw new Error(res.error);
    return res;
  });
  return RefundAttempt.findById(attempt._id).select("sideEffects").lean();
}

module.exports = { runSideEffects, reverseLoyalty };
