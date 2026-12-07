/**
 * Subscription price (Subscription spec v3.5 §6, §6.1, §9). Pure: the admin Edit
 * window, the organizer screen and the charged amount all use these functions.
 *
 *   base        Σ monthly module prices (Ordering, Reservations, Loyalty; px override or default)
 *   afterBundle base × (1 − bundle %)          by the number of monthly-priced modules
 *   perOrg      afterBundle × multi-org %       ladder 1…6+
 *   total       perOrg × orgs
 *   monthly     total − term discount           Annual and Two-year
 *   lowered     monthly × (1 − pct / 100)        the lowered price (§6.1)
 *   oneTime     billing setup fee                once per Company, with a payment module on
 *
 * Amounts in, euros; amounts out, euros rounded half-up to the cent. Intermediate
 * values are cleaned to 6 decimals so binary float never decides a cent (43.605 → 43.61).
 */
const MONTHLY_MODULES = ["ordering", "reservations", "loyalty"];
const PAYMENT_MODULES = ["ordering", "reservations", "ticketing"];
const ALL_MODULES = ["ordering", "reservations", "ticketing", "loyalty"];
const TERM_MONTHS = { monthly: 1, annual: 12, twoyear: 24 };
const GRACE_DAYS = 10;

const clean = (x) => Math.round((Number(x) || 0) * 1e6) / 1e6;
const eur = (x) => Math.round(clean(x) * 100 + 1e-6) / 100;
const set = (v) => v !== null && v !== undefined && v !== "";

/** The price inputs of a plan: modules, orgs, contract, and the per-item price overrides. */
function computePrice({ modules = [], orgs = 1, contract = "monthly", px = {} }, defaults) {
  const monthlyMods = modules.filter((m) => MONTHLY_MODULES.includes(m));
  const price = (m) => (set(px?.[m]) ? Number(px[m]) : Number(defaults.prices[m] || 0));
  const base = clean(monthlyMods.reduce((n, m) => n + price(m), 0));
  const bundlePct = Number(defaults.bundle[monthlyMods.length] || 0);
  const afterBundle = clean(base * (1 - bundlePct / 100));
  const n = Math.max(1, Math.floor(Number(orgs) || 1));
  const perOrgPct = Number(defaults.multiOrg[Math.min(n, 6) - 1] ?? 100);
  const total = clean(((afterBundle * perOrgPct) / 100) * n);
  const term = contract !== "monthly";
  const termPct = term ? Number(defaults.termDiscount || 0) : 0;
  const termDiscount = clean((total * termPct) / 100);
  return {
    modules: monthlyMods,
    base: eur(base),
    bundlePct,
    afterBundle: eur(afterBundle),
    orgs: n,
    perOrgPct,
    total: eur(total),
    termPct,
    termDiscount: eur(termDiscount),
    monthly: eur(total - termDiscount),
    raw: clean(total - termDiscount),
  };
}

/** Monthly price after the lowered price (§6.1). */
function monthlyPrice(plan, defaults, lowered) {
  const p = computePrice(plan, defaults);
  const pct = Number(lowered?.pct || 0);
  return pct > 0 ? eur(p.raw * (1 - pct / 100)) : p.monthly;
}

/** §6.1: the final amount the admin types becomes a percentage of the calculated price. */
function pctFromFinalAmount(plan, defaults, finalAmount) {
  const regular = computePrice(plan, defaults).monthly;
  if (!(regular > 0)) return 0;
  const pct = Math.round((1 - Number(finalAmount) / regular) * 10000) / 100;
  return Math.max(0, Math.min(100, pct));
}

const hasPaymentModule = (modules = []) => modules.some((m) => PAYMENT_MODULES.includes(m));

/** Billing setup fee due on this plan: a payment module is on and it was never paid (§4). */
function setupFeeDue({ modules, px }, defaults, billingSetupPaidAt) {
  if (billingSetupPaidAt || !hasPaymentModule(modules)) return 0;
  return set(px?.billing) ? eur(px.billing) : eur(defaults.billingSetupFee);
}

/** Price of one period: monthly × months of the contract. */
function periodAmount(plan, defaults, lowered) {
  return eur(monthlyPrice(plan, defaults, lowered) * (TERM_MONTHS[plan.contract] || 1));
}

/** Whole months from today to the next due date, rounded up (§9; prototype: days / 30.44). */
function monthsLeft(today, nextDueAt) {
  if (!nextDueAt) return 0;
  const days = Math.round((startOfUtcDay(nextDueAt) - startOfUtcDay(today)) / 86400000);
  return Math.max(1, Math.ceil(days / 30.44));
}

function startOfUtcDay(d) {
  const x = new Date(d);
  return Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate());
}

/** Add whole months, keeping the day of month (prototype addTermMonths). */
function addMonths(date, months) {
  const d = new Date(date);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes()));
}

/**
 * What a change costs (§9). current / next: { modules, orgs, contract, px }.
 *   monthly contract, or no period paid yet → nothing now, applies at the next charge
 *   term contract, upgrade                  → (new − old monthly) × months left, now, plus a due setup fee
 *   term contract, anything else            → nothing now, applies at the next renewal
 */
function changeQuote({ current, next, lowered, defaults, today = new Date(), nextDueAt, billingSetupPaidAt, started }) {
  const oldMonthly = monthlyPrice(current, defaults, lowered);
  // The contract type of a running term applies at renewal: price the new plan on the current contract.
  const nowPlan = { ...next, contract: current.contract };
  const newMonthly = monthlyPrice(nowPlan, defaults, lowered);
  const term = current.contract !== "monthly";
  const upgrade = newMonthly > oldMonthly + 0.005;
  const chargeNow = Boolean(started && term && upgrade && nextDueAt && new Date(nextDueAt) > today);
  const months = chargeNow ? monthsLeft(today, nextDueAt) : 0;
  const upCharge = chargeNow ? eur((newMonthly - oldMonthly) * months) : 0;
  const setup = chargeNow ? setupFeeDue(next, defaults, billingSetupPaidAt) : 0;
  return {
    oldMonthly,
    newMonthly: monthlyPrice(next, defaults, lowered),
    term,
    upgrade,
    chargeNow,
    monthsLeft: months,
    upCharge,
    setupFee: setup,
    dueNow: eur(upCharge + setup),
    added: (next.modules || []).filter((m) => !(current.modules || []).includes(m)),
    removed: (current.modules || []).filter((m) => !(next.modules || []).includes(m)),
  };
}

module.exports = {
  MONTHLY_MODULES,
  PAYMENT_MODULES,
  ALL_MODULES,
  TERM_MONTHS,
  GRACE_DAYS,
  eur,
  computePrice,
  monthlyPrice,
  pctFromFinalAmount,
  setupFeeDue,
  periodAmount,
  hasPaymentModule,
  monthsLeft,
  addMonths,
  changeQuote,
};
