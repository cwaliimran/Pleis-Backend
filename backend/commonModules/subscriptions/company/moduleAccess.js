/**
 * Module gating (Requirement Set #18 "lock modules not in plan", #88 "show only modules
 * included in organizer's plan").
 *
 *   ordering      always active: free and on by default for every organizer.
 *   reservations  active when the Company's subscription is Active, the module is in its
 *   ticketing     plan, and the plan has been paid: either a first payment went through
 *   loyalty       (startDate set) or nothing is owed for these modules (ticketing alone with
 *                 the setup fee paid, a 0 € override, ...). During the 10-day grace period
 *                 the subscription stays Active, so the modules stay on (spec §8).
 *
 * Only NEW sales are blocked when a module is off; existing bookings keep working.
 */
const mongoose = require("mongoose");
const { cache, invalidate } = require("../../../config/redis/redisCache");

const ALWAYS_ON = Object.freeze(["ordering"]);
const GATED_MODULES = Object.freeze(["reservations", "ticketing", "loyalty"]);
const CACHE_NS = "subscription:modules:v1";

/** Pure: the modules a subscription document makes active right now. */
function activeModulesOf(sub, defaults) {
  if (!sub || sub.status !== "Active") return [...ALWAYS_ON];
  const gated = (sub.modules || []).filter((m) => GATED_MODULES.includes(m));
  if (!gated.length) return [...ALWAYS_ON];
  if (!sub.startDate) {
    // Never paid: the gated modules count only when nothing is owed for them.
    const pricing = require("./subscriptionPricing");
    const plan = { modules: gated, orgs: sub.orgs || 1, contract: sub.contract || "monthly", px: sub.px || {} };
    const owed = pricing.periodAmount(plan, defaults, sub.lowered) + pricing.setupFeeDue(plan, defaults, sub.billingSetupPaidAt);
    if (owed > 0) return [...ALWAYS_ON];
  }
  return [...ALWAYS_ON, ...gated];
}

/** Active modules of a Company (organizer user id). Unknown company → ordering only. */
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

const invalidateModules = (companyId) => invalidate(`${CACHE_NS}:${companyId}`);

/** The Company an organizer-side request acts for (organizer / manager / staff); admins → null. */
function companyOfRequest(req) {
  const type = req.user?.userType || req.user?.accountState?.userType;
  if (type === "admin") return null;
  if (type === "organizer") return req.user._id;
  return req.query?.companyOrganizer || req.body?.companyOrganizer || null;
}

/**
 * Express middleware for organizer-side routes that create something new to sell.
 * Admins pass; an organizer / manager / staff of a Company without the module gets 403.
 */
const requireModule = (module) => async (req, res, next) => {
  const companyId = companyOfRequest(req);
  if (!companyId) return next();
  try {
    await assertModule(companyId, module);
    return next();
  } catch (error) {
    const { sendResponse } = require("../../../helperUtils/responseUtil");
    return sendResponse({ res, statusCode: error.statusCode || 403, translationKey: error.message, data: error.data || null });
  }
};

module.exports = {
  ALWAYS_ON,
  GATED_MODULES,
  activeModulesOf,
  getActiveModules,
  hasModule,
  assertModule,
  invalidateModules,
  companyOfRequest,
  companyOfOrganization,
  requireModule,
};
