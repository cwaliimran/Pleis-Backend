/**
 * Fee model at write time (Logging Schema v17 `transactions`; Payout v16 §4.2,
 * §4.3; Subscription v3.5 §1.1).
 *
 * Integer cents only. Every component is rounded half-up on its own, then the
 * nets are derived so that   organizer_net + pleis_net + gateway_cost = captured.
 *
 * Rates are fractions (0.015 = 1.5 %). They are turned into basis points before
 * multiplying so that 1.5 % of 53.00 is exactly 0.795 -> 0.80, never 0.79
 * (binary floating point would give 79.49999…).
 *
 *   commission   on the VALUE OF THE SALE
 *                  ordering:     (order amount − voucher_applied) × c   (never on the tip)
 *                  ticketing:    ticket price (without service fee) × c
 *                  reservations: on the prepayment row when it is written (16.12.2026),
 *                                min(max(rate × prepaid, floor), cap); a free reservation
 *                                (nothing prepaid) gets its own reservation_commission row
 *   processing   on the amount ACTUALLY CAPTURED, only when Pleis collects
 *                  (ordering + reservations; 0 on ticketing and off-app)
 *   gateway      on the amount actually captured (0 off-app)
 */

const BPS = 10000;

/** Fraction or percent → integer basis points (Decimal(6,4) precision). */
function toBps(rate) {
  let r = Number(rate);
  if (!Number.isFinite(r) || r <= 0) return 0;
  if (r > 1) r /= 100; // 1.5 → 0.015
  return Math.round(Math.min(r, 1) * BPS);
}

/** Fraction rate, 4 decimals, from any accepted input. */
function normalizeRate(rate) {
  return toBps(rate) / BPS;
}

function cents(value) {
  const n = Math.round(Number(value) || 0);
  return Number.isFinite(n) ? n : 0;
}

/** amountCents × rate, half-up on the absolute value (sign kept). */
function pct(amountCents, rate) {
  const a = cents(amountCents);
  const q = Math.abs(a) * toBps(rate);
  const r = Math.floor((q + BPS / 2) / BPS);
  return a < 0 ? -r : r;
}

function assertInvariant(row, base) {
  const sum = row.organizerNetCents + row.pleisNetCents + row.gatewayCostCents;
  if (sum !== base) {
    const err = new Error(
      `fee_model_invariant_broken: ${row.organizerNetCents} + ${row.pleisNetCents} + ${row.gatewayCostCents} != ${base}`,
    );
    err.code = "FEE_MODEL_INVARIANT";
    throw err;
  }
  return row;
}

function snapshot(rates = {}) {
  return {
    commission: normalizeRate(rates.commission),
    processing: normalizeRate(rates.processing),
    gateway: normalizeRate(rates.gateway),
    floorCents: rates.floorCents != null ? cents(rates.floorCents) : null,
    capCents: rates.capCents != null ? cents(rates.capCents) : null,
    source: rates.source || "platform_default",
  };
}

/**
 * ordering_purchase.
 *   grossCents   order amount without the tip, before the voucher
 *   tipCents     tip (napojnica)
 *   voucherCents voucher-funded part (already paid out at the reservation)
 *   offApp       true when the venue collected (cash / terminal / other)
 */
function orderingPurchase({ grossCents, tipCents = 0, voucherCents = 0, offApp = false, rates }) {
  const gross = Math.max(0, cents(grossCents));
  const tip = Math.max(0, cents(tipCents));
  const voucher = Math.min(gross, Math.max(0, cents(voucherCents)));
  const commission = pct(gross - voucher, rates.commission);
  if (offApp) {
    return assertInvariant(
      {
        transactionType: "ordering_purchase",
        grossCents: gross,
        tipCents: tip,
        voucherAppliedCents: voucher,
        serviceFeeCents: 0,
        capturedCents: 0,
        commissionCents: commission,
        processingFeeCents: 0,
        gatewayCostCents: 0,
        organizerNetCents: -commission,
        pleisNetCents: commission,
        rates: { ...snapshot(rates), processing: 0, gateway: 0 },
      },
      0,
    );
  }
  const captured = gross + tip - voucher;
  const processing = pct(captured, rates.processing);
  const gateway = pct(captured, rates.gateway);
  return assertInvariant(
    {
      transactionType: "ordering_purchase",
      grossCents: gross,
      tipCents: tip,
      voucherAppliedCents: voucher,
      serviceFeeCents: 0,
      capturedCents: captured,
      commissionCents: commission,
      processingFeeCents: processing,
      gatewayCostCents: gateway,
      organizerNetCents: captured - commission - processing,
      pleisNetCents: commission + processing - gateway,
      rates: snapshot(rates),
    },
    captured,
  );
}

/** ticketing_purchase: the buyer pays ticket price + service fee; no processing fee. */
function ticketingPurchase({ ticketPriceCents, serviceFeeCents = 0, rates }) {
  const price = Math.max(0, cents(ticketPriceCents));
  const fee = Math.max(0, cents(serviceFeeCents));
  const received = price + fee;
  const commission = pct(price, rates.commission);
  const gateway = pct(received, rates.gateway);
  return assertInvariant(
    {
      transactionType: "ticketing_purchase",
      grossCents: received,
      tipCents: 0,
      voucherAppliedCents: 0,
      serviceFeeCents: fee,
      capturedCents: received,
      commissionCents: commission,
      processingFeeCents: 0,
      gatewayCostCents: gateway,
      organizerNetCents: received - commission - fee,
      pleisNetCents: commission + fee - gateway,
      rates: { ...snapshot(rates), processing: 0, floorCents: null, capCents: null },
    },
    received,
  );
}

/**
 * reservation_purchase (prepaid minimum spend). Like ordering (client 16.12.2026):
 * the commission is charged on the payment row when it is written,
 * min(max(rate × prepaid, floor), cap); a refund gives it back on its reverse row.
 *   commissionOnPurchase false: the pre-16.12.2026 rule (commission 0 here, its own
 *   reservation_commission row at check-in or no-show), only for recomputing old rows.
 */
function reservationPurchase({ prepaidCents, rates, commissionOnPurchase = true }) {
  const prepaid = Math.max(0, cents(prepaidCents));
  const commission = commissionOnPurchase && prepaid > 0 ? reservationCommissionCents({ prepaidCents: prepaid, rates }) : 0;
  const processing = pct(prepaid, rates.processing);
  const gateway = pct(prepaid, rates.gateway);
  return assertInvariant(
    {
      transactionType: "reservation_purchase",
      grossCents: prepaid,
      tipCents: 0,
      voucherAppliedCents: 0,
      serviceFeeCents: 0,
      capturedCents: prepaid,
      commissionCents: commission,
      processingFeeCents: processing,
      gatewayCostCents: gateway,
      organizerNetCents: prepaid - commission - processing,
      pleisNetCents: commission + processing - gateway,
      commissionOnPurchase: Boolean(commissionOnPurchase),
      rates: snapshot(rates),
    },
    prepaid,
  );
}

/** min(max(rate × prepaid, floor), cap); a free reservation (prepaid 0) carries the floor. */
function reservationCommissionCents({ prepaidCents, rates }) {
  const byRate = pct(Math.max(0, cents(prepaidCents)), rates.commission);
  const floor = rates.floorCents != null ? cents(rates.floorCents) : 0;
  let value = Math.max(byRate, floor);
  if (rates.capCents != null && cents(rates.capCents) > 0) value = Math.min(value, cents(rates.capCents));
  return value;
}

/**
 * reservation_commission row (written at check-in / no-show / auto check-in): only a
 * free reservation (nothing prepaid) and a prepayment written before 16.12.2026,
 * which carries no commission of its own.
 */
function reservationCommission({ prepaidCents, rates, waivedByAllowance = false }) {
  const commission = waivedByAllowance ? 0 : reservationCommissionCents({ prepaidCents, rates });
  return assertInvariant(
    {
      transactionType: "reservation_commission",
      grossCents: 0,
      tipCents: 0,
      voucherAppliedCents: 0,
      serviceFeeCents: 0,
      capturedCents: 0,
      commissionCents: commission,
      processingFeeCents: 0,
      gatewayCostCents: 0,
      organizerNetCents: -commission,
      pleisNetCents: commission,
      commissionWaivedByAllowance: Boolean(waivedByAllowance),
      rates: { ...snapshot(rates), processing: 0, gateway: 0 },
    },
    0,
  );
}

/** subscription_payment: Pleis B2B revenue; nothing goes to an organizer. */
function subscriptionPayment({ amountCents, rates }) {
  const captured = Math.max(0, cents(amountCents));
  const gateway = pct(captured, rates.gateway);
  return assertInvariant(
    {
      transactionType: "subscription_payment",
      grossCents: captured,
      tipCents: 0,
      voucherAppliedCents: 0,
      serviceFeeCents: 0,
      capturedCents: captured,
      commissionCents: 0,
      processingFeeCents: 0,
      gatewayCostCents: gateway,
      organizerNetCents: 0,
      pleisNetCents: captured - gateway,
      rates: { ...snapshot(rates), commission: 0, processing: 0, floorCents: null, capCents: null },
    },
    captured,
  );
}

/** Pleis gross = commission + processing fee + service fee (one of the last two is always 0). */
function pleisGrossCents(row) {
  return cents(row.commissionCents) + cents(row.processingFeeCents) + cents(row.serviceFeeCents);
}

module.exports = {
  BPS,
  toBps,
  normalizeRate,
  pct,
  orderingPurchase,
  ticketingPurchase,
  reservationPurchase,
  reservationCommission,
  reservationCommissionCents,
  subscriptionPayment,
  pleisGrossCents,
  assertInvariant,
};
