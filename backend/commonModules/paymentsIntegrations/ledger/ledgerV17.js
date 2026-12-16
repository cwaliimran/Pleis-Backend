/**
 * v17 fields of a purchase row (Logging Schema v17 `transactions`), shared by
 * the capture writer (ledgerWriter.js) and the backfill (scripts/migrateLedgerV17.js)
 * so a backfilled row and a freshly written one are built the same way.
 *
 *   entryKey, transactionType, status, grossCents, tipAmountCents,
 *   voucherAppliedCents, serviceFeeCents, capturedCents, commissionCents,
 *   processingFeeCents, gatewayCostCents, organizerNetCents, pleisNetCents,
 *   rates{…}, payoutEligibleAt, freeCancelUntil, documentStatus
 *
 * `capturedCents` is anchored to what was actually charged (amountCents, the
 * Monri amount) so the split always adds up to the money received.
 */
const mongoose = require("mongoose");
const feeModel = require("./feeModel");
const { resolveRates } = require("./rateResolver");

const PURCHASE_TYPE = {
  ORDERING: "ordering_purchase",
  TICKETING: "ticketing_purchase",
  RESERVATION: "reservation_purchase",
  SUBSCRIPTION: "subscription_payment",
};

const DELIVERED = new Set(["delivered", "completed"]);

/** Euros → cents without the binary-float trap (3.675 → 368, not 367). */
function eurToCents(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(Number((n * 100).toFixed(4)));
}

function purchaseEntryKey(module, orderId) {
  return `purchase:${module}:${String(orderId)}`;
}

/** Delivered time of an order: the update that set it delivered, else updatedAt. */
function deliveredAtOf(order) {
  if (!order || !DELIVERED.has(String(order.status || ""))) return null;
  const hist = Array.isArray(order.updateHistory) ? order.updateHistory : [];
  for (let i = hist.length - 1; i >= 0; i -= 1) {
    const s = hist[i]?.updateData?.status;
    if (s && DELIVERED.has(String(s))) return hist[i].updatedAt || null;
  }
  return order.updatedAt || null;
}

/** First slot start − policy hours; policy disabled → no free window (eligible at capture). */
function freeCancelUntilOf(reservation, policy) {
  if (!reservation || policy?.status !== "enabled") return null;
  const { getReservationStartTime } = require("../../../app/reservations/cancellationPolicy");
  const start = getReservationStartTime(reservation);
  if (!start) return null;
  const hours = Number(policy.hoursBeforeReservation) || 0;
  return new Date(start.getTime() - hours * 3600 * 1000);
}

/**
 * Reads what the split needs from the order behind the row.
 * Every field is optional: a missing document falls back to the ledger amount.
 */
async function loadCaptureContext(module, orderId) {
  const ctx = {};
  if (!orderId) return ctx;
  try {
    if (module === "ORDERING") {
      const MenuOrders = require("@OrdersModel");
      const order = await MenuOrders.findById(orderId)
        .select("totalPrice priceBreakdown status updatedAt updateHistory.updatedAt updateHistory.updateData.status")
        .lean();
      if (order) {
        ctx.tipCents = eurToCents(order.priceBreakdown?.tip || 0);
        ctx.voucherCents = eurToCents(order.priceBreakdown?.voucherDiscount || 0);
        ctx.totalCents = eurToCents(order.totalPrice || 0);
        ctx.deliveredAt = deliveredAtOf(order);
      }
    } else if (module === "TICKETING") {
      const { TicketingOrders } = require("@TicketingOrdersModel");
      const order = await TicketingOrders.findById(orderId).select("orderPricing event").lean();
      if (order?.orderPricing) {
        ctx.ticketPriceCents = eurToCents(order.orderPricing.subtotal || 0);
        ctx.serviceFeeCents = eurToCents(order.orderPricing.taxAmount || 0);
      }
      if (order?.event) {
        const event = await mongoose.model("Event").findById(order.event).select("schedule.endDateTime").lean();
        ctx.eventEndAt = event?.schedule?.endDateTime || null;
      }
    } else if (module === "RESERVATION") {
      const { UserReservations } = require("@UserReservationsModel");
      const reservation = await UserReservations.findById(orderId)
        .select("amount organizationId timingSlots")
        .lean();
      if (reservation) {
        ctx.prepaidCents = eurToCents(reservation.amount || 0);
        let policy = null;
        try {
          const prefs = await mongoose
            .model("ReservationPreferences")
            .findOne({ organization: reservation.organizationId })
            .select("cancellationPolicy")
            .lean();
          policy = prefs?.cancellationPolicy || null;
        } catch {
          policy = null;
        }
        ctx.policySnapshot = policy
          ? { status: policy.status, hoursBeforeReservation: Number(policy.hoursBeforeReservation) || 0 }
          : null;
        ctx.freeCancelUntil = freeCancelUntilOf(reservation, policy);
      }
    }
  } catch (err) {
    console.warn(`[ledger v17] context ${module} ${orderId}:`, err.message);
  }
  return ctx;
}

/**
 * Computes the stored v17 split for a purchase row.
 * @param {object} row   ledger row (or the insert doc): module, orderId, amountCents,
 *                       tipAmountCents, paymentChannel, capturedAt, companyOrganizer
 * @param {object} [opts] { ctx, rates, platform, gateway, rateSource }
 */
async function computePurchaseFields(row, opts = {}) {
  const module = row.module;
  const ctx = opts.ctx || (await loadCaptureContext(module, row.orderId));
  const at = row.capturedAt ? new Date(row.capturedAt) : new Date();
  const rates =
    opts.rates ||
    (await resolveRates({
      module,
      at,
      companyId: row.companyOrganizer,
      platform: opts.platform,
      gateway: opts.gateway,
    }));
  if (opts.rateSource) rates.source = opts.rateSource;

  const offApp = row.paymentChannel === "offapp";
  const amountCents = Math.round(Number(row.amountCents) || 0);
  let split;
  let payoutEligibleAt = null;

  if (module === "ORDERING") {
    // The order document is the source: totalPrice is what the guest paid
    // (gross + tip − voucher). The ledger amount is not used here because the
    // finalizer writes totalPrice + voucher and the webhook writes totalPrice.
    const tip = ctx.tipCents != null ? ctx.tipCents : Math.round(Number(row.tipAmountCents) || 0);
    const voucher = ctx.voucherCents || 0;
    const paid = ctx.totalCents != null ? ctx.totalCents : Math.max(0, amountCents - voucher);
    const gross = Math.max(0, paid - tip + voucher);
    split = feeModel.orderingPurchase({ grossCents: gross, tipCents: tip, voucherCents: voucher, offApp, rates });
    if (offApp) split.grossCents = gross; // off-app: nothing captured, gross still recorded
    payoutEligibleAt = ctx.deliveredAt || null;
  } else if (module === "TICKETING") {
    let price = ctx.ticketPriceCents;
    let fee = ctx.serviceFeeCents;
    if (price == null || fee == null || price + fee !== amountCents) {
      // Ledger amount is the truth for what was charged; keep the fee, derive the price.
      fee = Math.min(Math.max(0, fee || 0), amountCents);
      price = amountCents - fee;
    }
    split = feeModel.ticketingPurchase({ ticketPriceCents: price, serviceFeeCents: fee, rates });
    payoutEligibleAt = ctx.eventEndAt ? new Date(ctx.eventEndAt) : null;
  } else if (module === "RESERVATION") {
    // The commission is on the prepayment row (16.12.2026). A backfill of an older row
    // passes commissionOnPurchase false: that one got its commission at check-in.
    split = feeModel.reservationPurchase({
      prepaidCents: amountCents,
      rates,
      commissionOnPurchase: opts.commissionOnPurchase !== false,
    });
    // Pays out on its own once the free cancellation window closes (v17).
    payoutEligibleAt = ctx.freeCancelUntil || at;
  } else if (module === "SUBSCRIPTION") {
    split = feeModel.subscriptionPayment({ amountCents, rates });
  } else {
    return null;
  }

  // A fully voucher-funded order: nothing captured, the voucher was paid out and
  // commissioned at the reservation that sold it (v17 exclusion_reason VOUCHER_FUNDED).
  const voucherFunded =
    module === "ORDERING" && !offApp && split.capturedCents === 0 && split.voucherAppliedCents > 0;

  return {
    schemaVersion: 17,
    voucherFunded,
    entryKey: row.entryKey || purchaseEntryKey(module, row.orderId),
    transactionType: PURCHASE_TYPE[module],
    grossCents: split.grossCents,
    tipAmountCents: split.tipCents,
    voucherAppliedCents: split.voucherAppliedCents,
    serviceFeeCents: split.serviceFeeCents,
    capturedCents: split.capturedCents,
    commissionCents: split.commissionCents,
    processingFeeCents: split.processingFeeCents,
    gatewayCostCents: split.gatewayCostCents,
    organizerNetCents: split.organizerNetCents,
    pleisNetCents: split.pleisNetCents,
    rates: { ...split.rates, pspRateId: rates.pspRateId || null },
    payoutEligibleAt,
    freeCancelUntil: module === "RESERVATION" ? ctx.freeCancelUntil || null : null,
    commissionOnPurchase: module === "RESERVATION" ? Boolean(split.commissionOnPurchase) : false,
    // Off-app: the organizer fiscalizes its own receipt; Pleis has no document (v17).
    documentStatus: offApp ? "NONE" : "PENDING",
  };
}

/**
 * Split of a row as the readers need it: stored v17 values when present,
 * else computed now with today's rates (rows not backfilled yet).
 */
function storedSplit(entry) {
  if (entry?.organizerNetCents == null || entry?.pleisNetCents == null) return null;
  return {
    module: entry.module,
    transactionType: entry.transactionType || PURCHASE_TYPE[entry.module] || null,
    receivedCents: Math.round(Number(entry.amountCents) || 0),
    grossCents: entry.grossCents ?? null,
    tipCents: entry.tipAmountCents || 0,
    voucherAppliedCents: entry.voucherAppliedCents || 0,
    serviceFeeCents: entry.serviceFeeCents || 0,
    capturedCents: entry.capturedCents ?? null,
    commissionCents: entry.commissionCents ?? 0,
    processingFeeCents: entry.processingFeeCents ?? 0,
    gatewayCostCents: entry.gatewayCostCents ?? 0,
    organizerNetCents: entry.organizerNetCents,
    pleisNetCents: entry.pleisNetCents,
    rates: entry.rates || {},
    stored: true,
  };
}

module.exports = {
  PURCHASE_TYPE,
  eurToCents,
  purchaseEntryKey,
  deliveredAtOf,
  freeCancelUntilOf,
  loadCaptureContext,
  computePurchaseFields,
  storedSplit,
};
