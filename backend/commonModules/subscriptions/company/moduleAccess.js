/**
 * Module gating (Requirement Set #18 "lock modules not in plan", #88 "show only modules
 * included in organizer's plan").
 *
 *   ordering      active when the Company's subscription is Active, the module is in its
 *   reservations  plan, and the plan has been paid: either a first payment went through
 *   ticketing     (startDate set) or nothing is owed for these modules (a 0 € override, ...).
 *   loyalty       During the 10-day grace period the subscription stays Active, so the
 *                 modules stay on (spec §8).
 *
 * Ticketing has no monthly fee but is a payment module (subscription spec §4): it is on
 * only once the billing setup fee is paid (or waived with a 0 € override), and selling
 * also needs the Company's Billko API key (Billko v3.5 §2.2: "an organization without a
 * valid Billko key cannot sell. Block publishing and checkout"). Client decision
 * 16.12.2026, replacing "ticketing is always on".
 *
 * A module that is off still shows its existing data (bookings, orders, reservations,
 * members); only NEW things are blocked: new sales, new offerings, new club members,
 * loyalty points on new purchases.
 */
const mongoose = require("mongoose");
const { cache, invalidate } = require("../../../config/redis/redisCache");

const ALWAYS_ON = Object.freeze([]);
const GATED_MODULES = Object.freeze(["ordering", "reservations", "ticketing", "loyalty"]);
const CACHE_NS = "subscription:modules:v2"; // v2: ticketing gated (16.12.2026)

/** Pure: the modules a subscription document makes active right now. */
function activeModulesOf(sub, defaults) {
  if (!sub || sub.status !== "Active") return [...ALWAYS_ON];
  const gated = (sub.modules || []).filter((m) => GATED_MODULES.includes(m));
  if (!gated.length) return [...ALWAYS_ON];
  const pricing = require("./subscriptionPricing");
  const plan = { modules: gated, orgs: sub.orgs || 1, contract: sub.contract || "monthly", px: sub.px || {} };
  const setupOwed = pricing.setupFeeDue(plan, defaults, sub.billingSetupPaidAt);
  if (!sub.startDate) {
    // Never paid: the gated modules count only when nothing is owed for them.
    const owed = pricing.periodAmount(plan, defaults, sub.lowered) + setupOwed;
    if (owed > 0) return [...ALWAYS_ON];
  }
  // Ticketing costs nothing a month: the billing setup fee is what turns it on (§4).
  return [...ALWAYS_ON, ...gated.filter((m) => m !== "ticketing" || setupOwed <= 0)];
}

/** Active modules of a Company (organizer user id). Unknown company → ticketing only. */
async function getActiveModules(companyId) {
  if (!companyId || !mongoose.isValidObjectId(String(companyId))) return [...ALWAYS_ON];
  return cache({
    namespace: `${CACHE_NS}:${companyId}`,
    ttl: 60,
    fetchFn: async () => {
      try {
        const svc = require("./companySubscriptionService");
        const { loadPlatformDefaults } = require("./platformDefaults");
        const [sub, defaults] = await Promise.all([svc.loadForCompany(String(companyId)), loadPlatformDefaults()]);
        return activeModulesOf(sub, defaults);
      } catch (e) {
        return [...ALWAYS_ON];
      }
    },
  });
}

/**
 * Companies (organizer user ids, as ObjectIds) for which `module` is active — for list
 * queries that must leave the others out (e.g. loyalty clubs in search and discovery).
 * Returns null for an always-on module (no filter needed).
 */
async function companyIdsWithModule(module) {
  if (ALWAYS_ON.includes(module)) return null;
  const ids = await cache({
    namespace: `${CACHE_NS}:list:${module}`,
    ttl: 60,
    fetchFn: async () => {
      const CompanySubscription = require("./CompanySubscription.model");
      const { loadPlatformDefaults } = require("./platformDefaults");
      const [subs, defaults] = await Promise.all([
        CompanySubscription.find({ status: "Active", modules: module }).lean(),
        loadPlatformDefaults(),
      ]);
      return subs.filter((s) => activeModulesOf(s, defaults).includes(module)).map((s) => String(s.companyId));
    },
  });
  return (ids || []).map((id) => new mongoose.Types.ObjectId(id));
}

const hasModule = async (companyId, module) =>
  ALWAYS_ON.includes(module) || (await getActiveModules(companyId)).includes(module);

/** Throws 403 module_not_in_plan when `module` is off for any of the given companies. */
async function assertModule(companyIds, module) {
  const ids = [...new Set((Array.isArray(companyIds) ? companyIds : [companyIds]).filter(Boolean).map(String))];
  for (const id of ids) {
    if (!(await hasModule(id, module))) {
      const err = new Error("module_not_in_plan");
      err.statusCode = 403;
      err.data = { module, companyId: id };
      throw err;
    }
  }
}

/** Company (organizer user id) that owns an organization / venue. */
async function companyOfOrganization(organizationId) {
  if (!organizationId || !mongoose.isValidObjectId(String(organizationId))) return null;
  const Organizations = require("@OrganizationModel");
  const org = await Organizations.findById(organizationId).select("creator").lean();
  return org?.creator ? String(org.creator) : null;
}

const invalidateModules = (companyId) =>
  Promise.all([invalidate(`${CACHE_NS}:${companyId}`), invalidate(`${CACHE_NS}:list:`)]);

/**
 * The Company an organizer-side request acts for; admins → null. Auth turns a manager into
 * the organizer; staff are resolved from the venue in the request, else from their venues.
 */
async function companyOfRequest(req) {
  const type = req.user?.userType || req.user?.accountState?.userType;
  if (type === "admin") return null;
  if (type === "organizer") return req.user._id;
  const explicit = req.query?.companyOrganizer || req.body?.companyOrganizer;
  if (explicit) return explicit;
  const orgId = req.body?.organizationId || req.body?.organization || req.query?.organizationId || req.query?.organization;
  const fromOrg = await companyOfOrganization(orgId);
  if (fromOrg) return fromOrg;
  if (type === "staff" && req.user?._id) {
    const Organizations = require("@OrganizationModel");
    const org = await Organizations.findOne({ status: "active", "staff.user": req.user._id }).select("creator").lean();
    return org?.creator ? String(org.creator) : null;
  }
  return null;
}

/**
 * Can the Company sell tickets? Ticketing in force (in the plan, billing setup fee paid)
 * and its Billko API key entered. { ready, inPlan, billkoKey }.
 */
async function ticketingReadiness(companyId) {
  if (!companyId || !mongoose.isValidObjectId(String(companyId))) return { ready: false, inPlan: false, billkoKey: false };
  const inPlan = await hasModule(companyId, "ticketing");
  const User = mongoose.model("User");
  const organizer = await User.findById(companyId).select("companyDetails.billkoApiKeyEncrypted").lean();
  const billkoKey = Boolean(organizer?.companyDetails?.billkoApiKeyEncrypted);
  return { ready: inPlan && billkoKey, inPlan, billkoKey };
}

/** Throws 403 ticketing_not_active or billko_account_required (publishing and checkout). */
async function assertTicketing(companyId) {
  const r = await ticketingReadiness(companyId);
  if (!r.inPlan) {
    const err = new Error("ticketing_not_active");
    err.statusCode = 403;
    err.data = { module: "ticketing", companyId: String(companyId) };
    throw err;
  }
  if (!r.billkoKey) {
    const err = new Error("billko_account_required");
    err.statusCode = 403;
    err.data = { module: "ticketing", companyId: String(companyId) };
    throw err;
  }
}

/**
 * Middleware for creating or publishing events. Admins pass. `when(req)` limits it to
 * the requests that publish (e.g. an update that sets the event active).
 */
const requireTicketing = (when) => async (req, res, next) => {
  try {
    if (when && !(await when(req))) return next();
    const companyId = await companyOfRequest(req);
    if (!companyId) return next();
    await assertTicketing(companyId);
    return next();
  } catch (error) {
    const { sendResponse } = require("../../../helperUtils/responseUtil");
    return sendResponse({ res, statusCode: error.statusCode || 403, translationKey: error.message, data: error.data || null });
  }
};

/**
 * Express middleware for organizer-side routes that create something new to sell.
 * Admins pass; an organizer / manager / staff of a Company without the module gets 403.
 */
const requireModule = (module) => async (req, res, next) => {
  try {
    const companyId = await companyOfRequest(req);
    if (!companyId) return next();
    await assertModule(companyId, module);
    return next();
  } catch (error) {
    const { sendResponse } = require("../../../helperUtils/responseUtil");
    return sendResponse({ res, statusCode: error.statusCode || 403, translationKey: error.message, data: error.data || null });
  }
};

/**
 * Gated modules the Company has a history in: data of its own (reservations, orders,
 * loyalty members or rewards) or a paid plan that held the module. Q&A-4 #2: a module
 * that is off AND has no history (a new Company on the free plan) is locked whole in
 * the Partner Dashboard; one with history keeps its pages and data read-only.
 */
async function modulesWithHistory(companyId) {
  if (!companyId || !mongoose.isValidObjectId(String(companyId))) return [];
  const id = new mongoose.Types.ObjectId(String(companyId));
  const safe = (p) => p.then(Boolean).catch(() => false);
  const Organizations = require("@OrganizationModel");
  const orgIds = (await Organizations.find({ creator: id }).select("_id").lean().catch(() => [])).map((o) => o._id);
  const { UserReservations } = require("@UserReservationsModel");
  const MenuOrders = require("@OrdersModel");
  const ClubMembers = require("@ClubMembersModel");
  const Reward = require("@RewardModel");
  const SubscriptionChangeLog = require("./SubscriptionChangeLog.model");
  const paidWith = (m) => safe(SubscriptionChangeLog.exists({ companyId: id, changeTypes: "payment", "after.modules": m }));
  const Event = mongoose.models.Event;
  const [res, ord, loyMembers, loyRewards, paidRes, paidOrd, paidLoy, events, paidTix] = await Promise.all([
    safe(UserReservations.exists({ companyOrganizer: id })),
    orgIds.length ? safe(MenuOrders.exists({ organization: { $in: orgIds } })) : false,
    safe((ClubMembers.default || ClubMembers.ClubMembers || ClubMembers).exists({ companyOrganizer: id })),
    safe((Reward.default || Reward.Reward || Reward).exists({ companyOrganizer: id })),
    paidWith("reservations"),
    paidWith("ordering"),
    paidWith("loyalty"),
    Event ? safe(Event.exists({ $or: [{ creator: id }, ...(orgIds.length ? [{ "basicInfo.organization": { $in: orgIds } }] : [])] })) : false,
    paidWith("ticketing"),
  ]);
  return [
    ...(ord || paidOrd ? ["ordering"] : []),
    ...(res || paidRes ? ["reservations"] : []),
    ...(events || paidTix ? ["ticketing"] : []),
    ...(loyMembers || loyRewards || paidLoy ? ["loyalty"] : []),
  ];
}

module.exports = {
  modulesWithHistory,
  ALWAYS_ON,
  GATED_MODULES,
  activeModulesOf,
  getActiveModules,
  companyIdsWithModule,
  hasModule,
  assertModule,
  invalidateModules,
  companyOfRequest,
  companyOfOrganization,
  requireModule,
  ticketingReadiness,
  assertTicketing,
  requireTicketing,
};
