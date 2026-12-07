/**
 * Platform defaults of Price Management (Subscription spec v3.5 §1, §11), with the
 * prototype v3.5 values where nothing is stored yet. Percent values stay percents
 * (5 = 5 %); amounts are euros.
 */
const PROTOTYPE = {
  prices: { ordering: 5, reservations: 15, loyalty: 10, ticketing: 0 },
  billingSetupFee: 39,
  svc: { rate: 3, fix: 0.7, vat: 25 },
  comm: { ordering: 5, ticketing: 6, reservations: 6, proc: 1.5 },
  resFloor: 2,
  resCap: 10,
  allow: { res: 30, ord: 50 },
  bundle: { 2: 10, 3: 15 },
  multiOrg: [100, 95, 90, 85, 80, 75],
  termDiscount: 10,
};

const set = (v) => v !== null && v !== undefined && v !== "";
const pick = (v, d) => (set(v) ? Number(v) : d);

/**
 * Commission, processing fee, floor and cap fall back exactly like the ledger's
 * rateResolver (stored Price Management value, else PLEIS_* env, else the
 * CONSTANTS default), so the screen always shows the rate that is charged.
 * Env rates are fractions (0.03) or percents (3); amounts in cents.
 */
function envPercent(name, fallbackPercent) {
  const raw = process.env[name];
  if (raw === undefined || raw === "" || !Number.isFinite(Number(raw))) return fallbackPercent;
  const n = Number(raw);
  return Math.round((n > 1 ? n : n * 100) * 10000) / 10000;
}
function envEuros(name, fallbackEuros) {
  const raw = process.env[name];
  if (raw === undefined || raw === "" || !Number.isFinite(Number(raw))) return fallbackEuros;
  return Number(raw) / 100;
}
function ledgerFallbacks() {
  const { LEDGER_RATE_DEFAULTS } = require("../../../config/CONSTANTS");
  return {
    ordering: envPercent("PLEIS_ORDERING_COMMISSION", 0),
    ticketing: envPercent("PLEIS_TICKETING_COMMISSION", 0),
    reservations: envPercent("PLEIS_RESERVATION_COMMISSION", (LEDGER_RATE_DEFAULTS.reservationCommission || 0) * 100),
    proc: envPercent("PLEIS_PROCESSING_RATE", (LEDGER_RATE_DEFAULTS.processingRate || 0) * 100),
    resFloor: envEuros("PLEIS_RESERVATION_FLOOR_CENTS", (LEDGER_RATE_DEFAULTS.reservationFloorCents || 0) / 100),
    resCap: envEuros("PLEIS_RESERVATION_CAP_CENTS", LEDGER_RATE_DEFAULTS.reservationCapCents == null ? null : LEDGER_RATE_DEFAULTS.reservationCapCents / 100),
  };
}

/** Normalized defaults from a SubscriptionSettings document (or none). */
function defaultsFrom(doc) {
  const d = doc || {};
  const priceOf = (m) => (d.modulePricing || []).find((p) => p.module === m)?.price;
  const mo = d.multiOrgPricing || {};
  const ladder = [mo.oneOrg, mo.twoOrgs, mo.threeOrgs, mo.fourOrgs, mo.fiveOrgs, mo.sixPlusOrgs];
  const c = d.commissions || {};
  const L = ledgerFallbacks();
  // Stored percent values (5 = 5 %); the ledger reads 0 as "not charged", so a stored 0 counts.
  const pct = (v, fallback) => (set(v) ? (Number(v) > 0 && Number(v) <= 1 ? Number(v) * 100 : Number(v)) : fallback);
  return {
    prices: {
      ordering: pick(priceOf("ordering"), PROTOTYPE.prices.ordering),
      reservations: pick(priceOf("reservations"), PROTOTYPE.prices.reservations),
      loyalty: pick(priceOf("loyalty"), PROTOTYPE.prices.loyalty),
      ticketing: 0,
    },
    billingSetupFee: pick(d.billingSetupFee, PROTOTYPE.billingSetupFee),
    svc: {
      rate: pick(d.ticketingServiceFee?.rate, PROTOTYPE.svc.rate),
      fix: pick(d.ticketingServiceFee?.fix, PROTOTYPE.svc.fix),
      vat: pick(d.ticketingServiceFee?.vat, PROTOTYPE.svc.vat),
    },
    comm: {
      ordering: pct(c.orderingCommission, L.ordering),
      ticketing: pct(c.ticketingCommission, L.ticketing),
      reservations: pct(c.reservationCommission, L.reservations),
      proc: pct(c.processingFee, L.proc),
    },
    resFloor: pick(c.reservationCommissionFloor, L.resFloor),
    resCap: pick(c.reservationCommissionCap, L.resCap),
    allow: {
      res: pick(d.freeAllowance?.reservations, PROTOTYPE.allow.res),
      ord: pick(d.freeAllowance?.orders, PROTOTYPE.allow.ord),
    },
    bundle: {
      2: pick(d.bundleDiscounts?.twoModules || undefined, PROTOTYPE.bundle[2]),
      3: pick(d.bundleDiscounts?.threeModules || undefined, PROTOTYPE.bundle[3]),
    },
    multiOrg: ladder.map((v, i) => pick(v || undefined, PROTOTYPE.multiOrg[i])),
    termDiscount: pick(d.yearlyDiscount?.discountPercent || undefined, PROTOTYPE.termDiscount),
  };
}

async function loadPlatformDefaults() {
  const { SubscriptionSettings } = require("../SubscriptionSettings");
  const doc = await SubscriptionSettings.findOne({}).lean();
  return defaultsFrom(doc);
}

module.exports = { PROTOTYPE, defaultsFrom, loadPlatformDefaults };
