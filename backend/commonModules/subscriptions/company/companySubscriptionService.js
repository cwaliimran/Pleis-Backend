/**
 * Company subscription (Subscription spec v3.5 §2–§10): load (migrating the old
 * User.activeSubscription once), the view both roles see, edits with role gating
 * and the change log, what is due now, and the mirror onto the organizer user that
 * module gating still reads.
 */
const mongoose = require("mongoose");
const CompanySubscription = require("./CompanySubscription.model");
const SubscriptionChangeLog = require("./SubscriptionChangeLog.model");
const pricing = require("./subscriptionPricing");
const { loadPlatformDefaults } = require("./platformDefaults");

const ORGANIZER_FIELDS = ["modules", "orgs", "contract", "renewalMode"];
const ADMIN_ONLY = ["px", "comm", "svc", "allow", "finalAmount", "status", "startDate"];
const TXN_MODULES = ["ordering", "reservations", "ticketing"];
/** comm overrides: commission rates and processing fee (%), reservation floor and cap (EUR). */
const COMM_KEYS = ["ordering", "ticketing", "reservations", "proc", "resFloor", "resCap"];
const set = (v) => v !== null && v !== undefined && v !== "";

function fail(code, statusCode = 400, details = {}) {
  const err = new Error(code);
  err.code = code;
  err.statusCode = statusCode;
  err.details = details;
  throw err;
}

const planOf = (s) => ({ modules: [...(s.modules || [])], orgs: s.orgs || 1, contract: s.contract || "monthly", px: s.px || {} });

/* ------------------------------------------------------------- load */

const OLD_MODULES = { ordering: "ordering", reservations: "reservations", loyalty: "loyalty", ticketing: "ticketing" };

/** One subscription per Company; the first read migrates the user's activeSubscription. */
async function loadForCompany(companyId) {
  if (!mongoose.isValidObjectId(companyId)) fail("company_not_found", 404);
  const existing = await CompanySubscription.findOne({ companyId }).lean();
  if (existing) return existing;
  const { User } = require("@UsersModel");
  const user = await User.findById(companyId).select("activeSubscription accountState firstName lastName").lean();
  if (!user || user.accountState?.userType !== "organizer") fail("company_not_found", 404);
  const a = user.activeSubscription || {};
  const modules = [...new Set((a.subscriptionTypes || []).map((t) => OLD_MODULES[t]).filter(Boolean))];
  const paid = modules.length > 0 && Number(a.totalSubscriptionAmount || 0) > 0;
  const doc = {
    companyId,
    contractHolderUserId: companyId,
    contractNumber: `PLS-SUB-${String(companyId).slice(-6).toUpperCase()}`,
    modules,
    orgs: Math.max(1, Number(a.numberOfOrganizations || 1)),
    contract: a.pricingPlan === "yearly" ? "annual" : "monthly",
    startDate: paid ? a.startDate || null : null,
    currentPeriodStart: paid ? a.startDate || null : null,
    nextDueAt: paid ? a.endDate || null : null,
    status: ["inactive", "expired", "cancelled", "suspended"].includes(a.status) ? "Inactive" : "Active",
    migratedFromUserAt: new Date(),
  };
  try {
    return (await CompanySubscription.create(doc)).toObject();
  } catch (err) {
    if (err.code === 11000) return CompanySubscription.findOne({ companyId }).lean();
    throw err;
  }
}

/* ---------------------------------------------------------- rates */

/** Effective values for this Company: override if set, else the platform default. */
function effectiveRates(sub, D) {
  const pick = (v, d) => (set(v) ? Number(v) : d);
  return {
    prices: {
      ordering: pick(sub.px?.ordering, D.prices.ordering),
      reservations: pick(sub.px?.reservations, D.prices.reservations),
      loyalty: pick(sub.px?.loyalty, D.prices.loyalty),
      billing: pick(sub.px?.billing, D.billingSetupFee),
    },
    comm: {
      ordering: pick(sub.comm?.ordering, D.comm.ordering),
      ticketing: pick(sub.comm?.ticketing, D.comm.ticketing),
      reservations: pick(sub.comm?.reservations, D.comm.reservations),
      proc: pick(sub.comm?.proc, D.comm.proc),
    },
    svc: { rate: pick(sub.svc?.rate, D.svc.rate), fix: pick(sub.svc?.fix, D.svc.fix), vat: pick(sub.svc?.vat, D.svc.vat) },
    allow: { res: pick(sub.allow?.res, D.allow.res), ord: pick(sub.allow?.ord, D.allow.ord) },
    // Reservation commission floor & cap: the Company's own, else Price Management (euros).
    resFloor: pick(sub.comm?.resFloor, D.resFloor),
    resCap: pick(sub.comm?.resCap, D.resCap),
  };
}

/* ------------------------------------------------------------ due */

/** A pending change saved after the due date (inside grace) waits for the charge after the unpaid one. */
const changedDuringGrace = (sub) =>
  Boolean(sub.pendingChange && sub.pendingChangeAt && sub.nextDueAt && new Date(sub.pendingChangeAt) > new Date(sub.nextDueAt));

/**
 * What Pay now charges today.
 *   upgrade   a term upgrade waiting for its payment
 *   first     never paid (or ended): the first period + the billing setup fee if due
 *   renewal   the period is due or past due: the next period on the plan in force then
 */
function dueNow(sub, D, now = new Date()) {
  const lowered = sub.lowered;
  if (sub.pendingUpgrade) {
    const u = sub.pendingUpgrade;
    return {
      kind: "upgrade",
      amount: pricing.eur(u.dueNow),
      lines: [
        { label: `Upgrade · ${u.monthsLeft} months`, amount: pricing.eur(u.upCharge) },
        ...(u.setupFee > 0 ? [{ label: "Billing setup fee", amount: pricing.eur(u.setupFee) }] : []),
      ],
      plan: u.plan,
    };
  }
  const startsAgain = !sub.startDate || sub.status === "Inactive";
  // §8: a change made during the grace period affects the next charge, not the unpaid one.
  const changeForThisCharge = sub.pendingChange && !startsAgain && !changedDuringGrace(sub);
  const plan = changeForThisCharge ? { ...planOf(sub), ...sub.pendingChange, px: sub.px || {} } : planOf(sub);
  const due = startsAgain || (sub.nextDueAt && new Date(sub.nextDueAt) <= now) || sub.billingState === "past_due";
  if (!due) return { kind: "none", amount: 0, lines: [] };
  const period = pricing.periodAmount(plan, D, lowered);
  const setup = pricing.setupFeeDue(plan, D, sub.billingSetupPaidAt);
  if (!(period + setup > 0)) return { kind: startsAgain ? "first" : "renewal", amount: 0, lines: [], plan };
  const months = pricing.TERM_MONTHS[plan.contract] || 1;
  return {
    kind: startsAgain ? "first" : "renewal",
    amount: pricing.eur(period + setup),
    lines: [
      { label: months === 1 ? "1 month" : `${months} months`, amount: period },
      ...(setup > 0 ? [{ label: "Billing setup fee", amount: setup }] : []),
    ],
    plan,
  };
}

/* ----------------------------------------------------------- view */

async function companyName(companyId) {
  const { User } = require("@UsersModel");
  const u = await User.findById(companyId).select("firstName lastName username email companyDetails").lean();
  return {
    name: u?.companyDetails?.companyName || u?.companyDetails?.name || [u?.firstName, u?.lastName].filter(Boolean).join(" ") || u?.email || "",
    holder: u?.username || u?.email || "",
  };
}

/** §6 breakdown of a plan down to the monthly price, the lowered price, the period and the setup fee due. */
function priceOf(plan, sub, D) {
  const breakdown = pricing.computePrice(plan, D);
  return {
    ...breakdown,
    loweredPct: Number(sub.lowered?.pct || 0),
    calculated: breakdown.monthly,
    monthly: pricing.monthlyPrice(plan, D, sub.lowered),
    period: pricing.periodAmount(plan, D, sub.lowered),
    setupFee: effectiveRates(sub, D).prices.billing,
    setupFeeDue: pricing.setupFeeDue(plan, D, sub.billingSetupPaidAt),
    billingSetupPaidAt: sub.billingSetupPaidAt,
  };
}

/** When an Inactive subscription ended, and whether it ended because the grace period ran out (§8). */
async function endedOf(sub) {
  if (sub.status !== "Inactive") return null;
  const row = await SubscriptionChangeLog.findOne({ subscriptionId: sub._id, changeTypes: "status", "after.status": "Inactive" })
    .sort({ createdAt: -1 })
    .lean();
  if (!row) return { at: null, unpaid: false };
  const unpaid = row.actor?.role === "system";
  return { at: (unpaid && row.before?.graceUntil) || row.createdAt, unpaid };
}

/** Everything the Edit window and the organizer screen show. Admin also gets the raw overrides. */
async function viewOf(sub, { role, D, now = new Date() } = {}) {
  D = D || (await loadPlatformDefaults());
  const plan = planOf(sub);
  const eff = effectiveRates(sub, D);
  const names = await companyName(sub.companyId);
  const graceReminders = sub.billingState === "past_due" && sub.nextDueAt
    ? [1, 5, 9].map((d) => new Date(new Date(sub.nextDueAt).getTime() + d * 86400000))
    : [];
  return {
    id: String(sub._id),
    companyId: String(sub.companyId),
    company: names.name,
    contractHolder: names.holder,
    contractNumber: sub.contractNumber,
    plan: { modules: plan.modules, orgs: plan.orgs, contract: plan.contract },
    // Modules in force right now (#18 / #88 gating): in a paid plan; ticketing once the
    // billing setup fee is paid (§4).
    activeModules: require("./moduleAccess").activeModulesOf(sub, D),
    // What selling tickets still needs: ticketing in force and the Company's Billko key.
    ticketingSetup: await require("./moduleAccess").ticketingReadiness(sub.companyId).catch(() => null),
    // Gated modules off with no history of their own: locked whole in the Partner Dashboard (Q&A-4 #2).
    lockedModules: await (async () => {
      const access = require("./moduleAccess");
      const active = access.activeModulesOf(sub, D);
      const off = access.GATED_MODULES.filter((m) => !active.includes(m));
      if (!off.length) return [];
      const history = await access.modulesWithHistory(sub.companyId).catch(() => off);
      return off.filter((m) => !history.includes(m));
    })(),
    renewalMode: sub.renewalMode,
    status: sub.status,
    billingState: sub.billingState,
    graceUntil: sub.graceUntil,
    reminderDates: graceReminders,
    startDate: sub.startDate,
    currentPeriodStart: sub.currentPeriodStart,
    nextDueAt: sub.nextDueAt,
    price: priceOf(plan, sub, D),
    effective: eff,
    // Platform tiers the organizer screen states (per-organization ladder, bundle, term discount).
    tiers: { multiOrg: D.multiOrg, bundle: D.bundle, termDiscount: D.termDiscount },
    ended: await endedOf(sub),
    overrides: role === "superadmin" ? { px: sub.px || {}, comm: sub.comm || {}, svc: sub.svc || {}, allow: sub.allow || {} } : null,
    pendingChange: sub.pendingChange,
    pendingChangeMonthly: sub.pendingChange ? pricing.monthlyPrice({ ...plan, ...sub.pendingChange }, D, sub.lowered) : null,
    pendingUpgrade: sub.pendingUpgrade,
    due: dueNow(sub, D, now),
    editable: role === "superadmin" ? [...ORGANIZER_FIELDS, ...ADMIN_ONLY] : ORGANIZER_FIELDS,
    cardLabel: sub.cardLabel,
    automaticAvailable: Boolean(sub.cardTokenEncrypted),
  };
}

/* ---------------------------------------------------------- mirror */

/** Keep the organizer user in step while module gating still reads activeSubscription. */
async function mirrorToUser(sub, D) {
  D = D || (await loadPlatformDefaults());
  const { User } = require("@UsersModel");
  const active = sub.status === "Active";
  const mods = active ? (sub.modules || []).filter((m) => ["ordering", "reservations", "loyalty"].includes(m)) : [];
  const types = mods.length ? mods : ["free"];
  const monthly = pricing.monthlyPrice(planOf(sub), D, sub.lowered);
  const eff = effectiveRates(sub, D);
  await User.updateOne(
    { _id: sub.companyId },
    {
      $set: {
        "activeSubscription.subscriptionTypes": types,
        "activeSubscription.numberOfOrganizations": sub.orgs || 1,
        "activeSubscription.pricingPlan": sub.contract === "monthly" ? "monthly" : "yearly",
        "activeSubscription.status": active ? "active" : "inactive",
        "activeSubscription.totalSubscriptionAmount": monthly,
        "activeSubscription.startDate": sub.startDate || sub.createdAt || new Date(),
        "activeSubscription.endDate": sub.nextDueAt || null,
        "activeSubscription.orderingCommission": eff.comm.ordering,
        "activeSubscription.ticketingCommission": eff.comm.ticketing,
        "activeSubscription.reservationCommission": eff.comm.reservations,
      },
    },
  );
  // Module gating reads a cached copy (moduleAccess.js); every plan, payment or status change passes here.
  await require("./moduleAccess").invalidateModules(sub.companyId);
}

/* ---------------------------------------------------------- update */

const pickNum = (v) => (set(v) ? Number(v) : null);

function cleanOverride(obj, keys) {
  const out = {};
  for (const k of keys) out[k] = pickNum(obj?.[k]);
  return out;
}

const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Same modules (any order), organizations and contract. */
const samePlan = (a, b) =>
  sameJson([...(a.modules || [])].sort(), [...(b.modules || [])].sort()) && Number(a.orgs) === Number(b.orgs) && a.contract === b.contract;

/** The plan saved for the next charge (a pending change, or an unpaid term upgrade), or null. */
function scheduledPlanOf(sub) {
  const current = { modules: sub.modules || [], orgs: sub.orgs || 1, contract: sub.contract || "monthly" };
  if (sub.pendingChange) return { ...current, ...sub.pendingChange };
  if (sub.pendingUpgrade?.plan) return { ...current, ...sub.pendingUpgrade.plan };
  return null;
}

/**
 * Apply an edit. actor { userId, role: superadmin | organizer | manager, name }.
 * patch: modules, orgs, contract, renewalMode (both roles); px, comm, svc, allow,
 * finalAmount, status, startDate, reason (superadmin).
 * Returns { subscription view, quote, needsPayment }.
 */
async function updateSubscription({ companyId, patch = {}, actor, now = new Date() }) {
  const isAdmin = actor.role === "superadmin";
  const forbidden = Object.keys(patch).filter((k) => ADMIN_ONLY.includes(k));
  if (!isAdmin && forbidden.length) fail("field_admin_only", 403, { fields: forbidden });

  const D = await loadPlatformDefaults();
  const sub = await loadForCompany(companyId);
  const before = { ...sub };
  const $set = {};
  const changeTypes = new Set();
  const reason = String(patch.reason || "").trim();

  // --- plan (modules / orgs / contract)
  const next = {
    modules: Array.isArray(patch.modules) ? [...new Set(patch.modules)].filter((m) => pricing.ALL_MODULES.includes(m)) : sub.modules,
    orgs: patch.orgs != null ? Math.max(1, Math.floor(Number(patch.orgs) || 1)) : sub.orgs,
    contract: ["monthly", "annual", "twoyear"].includes(patch.contract) ? patch.contract : sub.contract,
  };
  if (next.modules.includes("loyalty") && !next.modules.some((m) => TXN_MODULES.includes(m))) fail("loyalty_needs_transaction_module", 400);
  const current = { modules: sub.modules, orgs: sub.orgs, contract: sub.contract };
  let planChanged = !samePlan(next, current);
  // The organizer screen shows the plan in force at the next charge (a saved change included).
  const scheduled = scheduledPlanOf(sub);
  if (!isAdmin && scheduled) {
    if (samePlan(next, scheduled)) {
      // The saved change sent back unchanged (e.g. only the renewal mode moved): keep it as it is.
      planChanged = false;
    } else if (!planChanged) {
      // Back to the plan in force: the saved change is cancelled.
      Object.assign($set, { pendingChange: null, pendingChangeAt: null, pendingUpgrade: null });
      if (!sameJson([...next.modules].sort(), [...scheduled.modules].sort())) changeTypes.add("modules");
      if (next.orgs !== scheduled.orgs) changeTypes.add("orgs");
      if (next.contract !== scheduled.contract) changeTypes.add("contract");
    }
  }
  if (planChanged) {
    if (!sameJson([...next.modules].sort(), [...current.modules].sort())) changeTypes.add("modules");
    if (next.orgs !== current.orgs) changeTypes.add("orgs");
    if (next.contract !== current.contract) changeTypes.add("contract");
  }

  let quote = null;
  let effectiveFrom = now;
  if (planChanged) {
    const started = Boolean(sub.startDate) && sub.status === "Active";
    if (!started || isAdmin) {
      // Nothing paid yet (or an admin correction): the plan changes at once.
      Object.assign($set, next, { pendingChange: null, pendingChangeAt: null, pendingUpgrade: null });
    } else {
      quote = pricing.changeQuote({
        current: { ...current, px: sub.px || {} },
        next: { ...next, px: sub.px || {} },
        lowered: sub.lowered,
        defaults: D,
        today: now,
        nextDueAt: sub.nextDueAt,
        billingSetupPaidAt: sub.billingSetupPaidAt,
        started,
      });
      if (quote.chargeNow) {
        // Term upgrade: active once paid (§9). A contract change in the same edit waits for renewal.
        $set.pendingUpgrade = {
          plan: { modules: next.modules, orgs: next.orgs, contract: current.contract },
          dueNow: quote.dueNow,
          upCharge: quote.upCharge,
          setupFee: quote.setupFee,
          monthsLeft: quote.monthsLeft,
          requestedAt: now,
        };
        $set.pendingChange = next.contract !== current.contract ? { ...next } : null;
        $set.pendingChangeAt = next.contract !== current.contract ? now : null;
      } else {
        // Monthly contract, or a term downgrade / interval change: at the next due date.
        $set.pendingChange = { ...next };
        $set.pendingChangeAt = now;
        $set.pendingUpgrade = null;
        effectiveFrom = sub.nextDueAt || now;
      }
    }
  }

  if (patch.renewalMode && patch.renewalMode !== sub.renewalMode) {
    if (!["automatic", "manual"].includes(patch.renewalMode)) fail("invalid_renewal_mode", 400);
    $set.renewalMode = patch.renewalMode;
    // Prototype v3.5: "No card is stored. Switching to Manual erases a stored card."
    if (patch.renewalMode === "manual") {
      $set.cardTokenEncrypted = null;
      $set.cardLabel = null;
    }
    changeTypes.add("renewal");
  }

  // --- admin-only fields
  if (isAdmin) {
    if (patch.px !== undefined) {
      const px = cleanOverride(patch.px, ["ordering", "reservations", "loyalty", "billing"]);
      if (!sameJson(px, cleanOverride(sub.px, ["ordering", "reservations", "loyalty", "billing"]))) {
        $set.px = px;
        changeTypes.add("prices");
      }
    }
    for (const [key, keys] of [["comm", COMM_KEYS], ["svc", ["rate", "fix", "vat"]], ["allow", ["res", "ord"]]]) {
      if (patch[key] === undefined) continue;
      // A key the patch leaves out keeps its stored value (an empty string clears it).
      const v = cleanOverride({ ...(sub[key] || {}), ...Object.fromEntries(Object.entries(patch[key] || {}).filter(([, x]) => x !== undefined)) }, keys);
      if (!sameJson(v, cleanOverride(sub[key], keys))) {
        $set[key] = v;
        changeTypes.add("rates");
      }
    }
    if (patch.finalAmount !== undefined) {
      const planForPrice = { ...planOf(sub), ...next, px: $set.px || sub.px || {} };
      const calculated = pricing.computePrice(planForPrice, D).monthly;
      const pct = set(patch.finalAmount) && Number(patch.finalAmount) < calculated ? pricing.pctFromFinalAmount(planForPrice, D, patch.finalAmount) : 0;
      if (pct !== Number(sub.lowered?.pct || 0)) {
        $set.lowered = { pct, setBy: actor.userId || null, setAt: now, reason };
        changeTypes.add("lowered_price");
      }
    }
    if (patch.status && patch.status !== sub.status) {
      if (!["Active", "Inactive"].includes(patch.status)) fail("invalid_status", 400);
      $set.status = patch.status;
      changeTypes.add("status");
    }
    if (patch.startDate !== undefined && set(patch.startDate)) {
      const start = new Date(patch.startDate);
      if (Number.isNaN(start.getTime())) fail("invalid_start_date", 400);
      if (!sub.startDate || start.getTime() !== new Date(sub.startDate).getTime()) {
        // Back-dating corrects the dates: the current period is the one that contains today.
        const months = pricing.TERM_MONTHS[$set.contract || sub.contract] || 1;
        let periodStart = start;
        let due = pricing.addMonths(start, months);
        while (due <= now) {
          periodStart = due;
          due = pricing.addMonths(due, months);
        }
        Object.assign($set, { startDate: start, currentPeriodStart: periodStart, nextDueAt: due });
        changeTypes.add("start_date");
      }
    }
    if ((changeTypes.has("rates") || changeTypes.has("lowered_price")) && !reason) fail("reason_required", 400);
  }

  if (!Object.keys($set).length) {
    return { subscription: await viewOf(sub, { role: actor.role, D, now }), quote, needsPayment: false, changed: false };
  }

  const updated = await CompanySubscription.findOneAndUpdate({ _id: sub._id }, { $set }, { new: true }).lean();

  // Change log: only what moved; the monthly price before and after; from when it is charged.
  const moved = Object.keys($set).filter((k) => !["pendingChangeAt"].includes(k));
  await SubscriptionChangeLog.create({
    subscriptionId: sub._id,
    companyId: sub.companyId,
    changeTypes: [...changeTypes],
    actor: { userId: actor.userId || null, role: actor.role, name: actor.name || "" },
    before: Object.fromEntries(moved.map((k) => [k, before[k] ?? null])),
    after: Object.fromEntries(moved.map((k) => [k, updated[k] ?? null])),
    monthlyBefore: pricing.monthlyPrice(planOf(before), D, before.lowered),
    monthlyAfter: pricing.monthlyPrice(
      updated.pendingUpgrade ? { ...planOf(updated), ...updated.pendingUpgrade.plan } : updated.pendingChange ? { ...planOf(updated), ...updated.pendingChange } : planOf(updated),
      D,
      updated.lowered,
    ),
    effectiveFrom: updated.pendingUpgrade ? null : effectiveFrom,
    reason,
  });

  await mirrorToUser(updated, D);
  return {
    subscription: await viewOf(updated, { role: actor.role, D, now }),
    quote,
    needsPayment: Boolean(updated.pendingUpgrade),
    changed: true,
  };
}

/** A preview of an edit without saving (the price "now vs after" of the organizer screen). */
async function previewChange({ companyId, patch = {}, now = new Date() }) {
  const D = await loadPlatformDefaults();
  const sub = await loadForCompany(companyId);
  const next = {
    modules: Array.isArray(patch.modules) ? [...new Set(patch.modules)] : sub.modules,
    orgs: patch.orgs != null ? Math.max(1, Math.floor(Number(patch.orgs) || 1)) : sub.orgs,
    contract: patch.contract || sub.contract,
    px: sub.px || {},
  };
  const started = Boolean(sub.startDate) && sub.status === "Active";
  const quote = pricing.changeQuote({
    current: planOf(sub),
    next,
    lowered: sub.lowered,
    defaults: D,
    today: now,
    nextDueAt: sub.nextDueAt,
    billingSetupPaidAt: sub.billingSetupPaidAt,
    started,
  });
  return {
    nowMonthly: pricing.monthlyPrice(planOf(sub), D, sub.lowered),
    afterMonthly: pricing.monthlyPrice(next, D, sub.lowered),
    breakdown: pricing.computePrice(next, D),
    // The plan on screen, in the same shape as the view's price (organizer "Your price").
    price: priceOf(next, sub, D),
    loweredPct: Number(sub.lowered?.pct || 0),
    setupFeeDue: pricing.setupFeeDue(next, D, sub.billingSetupPaidAt),
    whenCharged: !started ? "first_payment" : quote.chargeNow ? "now" : "next_due",
    nextDueAt: sub.nextDueAt,
    quote,
  };
}

/* ------------------------------------------------------------ list */

async function listSubscriptions({ page = 1, limit = 20, status, billingState, contract, module, search } = {}) {
  const { User } = require("@UsersModel");
  // Every organizer company has a subscription (Pleis Base at least): create the missing ones.
  const organizers = await User.find({ "accountState.userType": "organizer" }).select("_id").lean();
  const have = new Set((await CompanySubscription.find({}).select("companyId").lean()).map((s) => String(s.companyId)));
  for (const o of organizers) if (!have.has(String(o._id))) await loadForCompany(o._id).catch(() => null);

  const q = {};
  if (status) q.status = { $in: String(status).split(",") };
  if (billingState) q.billingState = { $in: String(billingState).split(",") };
  if (contract) q.contract = { $in: String(contract).split(",") };
  if (module) q.modules = { $in: String(module).split(",") };
  let ids = null;
  if (search) {
    const rx = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const users = await User.find({
      "accountState.userType": "organizer",
      $or: [{ email: rx }, { username: rx }, { firstName: rx }, { lastName: rx }, { "companyDetails.companyName": rx }],
    })
      .select("_id")
      .lean();
    ids = users.map((u) => u._id);
    q.companyId = { $in: ids };
  }
  const total = await CompanySubscription.countDocuments(q);
  const rows = await CompanySubscription.find(q)
    .sort({ createdAt: -1 })
    .skip((Math.max(1, page) - 1) * limit)
    .limit(limit)
    .lean();
  const D = await loadPlatformDefaults();
  const items = [];
  for (const s of rows) items.push(await viewOf(s, { role: "superadmin", D }));
  return { items, meta: { page: Number(page), limit: Number(limit), total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
}

async function changeLogOf(companyId, { limit = 50 } = {}) {
  return SubscriptionChangeLog.find({ companyId }).sort({ createdAt: -1 }).limit(limit).lean();
}

/** The ticketing service fee a Company's buyers pay: { rate, fix, vat } (override, else Price Management). */
async function serviceFeeFor(companyId) {
  const D = await loadPlatformDefaults();
  const sub = companyId && mongoose.isValidObjectId(companyId) ? await CompanySubscription.findOne({ companyId }).select("svc").lean() : null;
  return effectiveRates(sub || {}, D).svc;
}

module.exports = {
  changedDuringGrace,
  samePlan,
  scheduledPlanOf,
  serviceFeeFor,
  ORGANIZER_FIELDS,
  ADMIN_ONLY,
  planOf,
  loadForCompany,
  effectiveRates,
  dueNow,
  viewOf,
  mirrorToUser,
  updateSubscription,
  previewChange,
  listSubscriptions,
  changeLogOf,
  fail,
};
