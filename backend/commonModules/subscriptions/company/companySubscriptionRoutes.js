/**
 * Company subscription API (Subscription spec v3.5).
 *
 * /admin/company-subscriptions (superadmin)
 *   GET    /                       Manage Subscriptions list (status, billingState, contract, module, search, page, limit)
 *   GET    /price-management       platform defaults
 *   PUT    /price-management       save platform defaults
 *   GET    /:companyId             Edit window
 *   PUT    /:companyId             save (every field; reason for rates and final amount)
 *   POST   /:companyId/preview     price of an edit before saving
 *   GET    /:companyId/change-log
 *
 * /organizer/company-subscription (the organizer's own Company)
 *   GET    /            Payments > Subscription
 *   PUT    /            modules, orgs, contract, renewalMode
 *   POST   /preview     price now vs after, and when it is charged
 *   POST   /pay         Pay now: { payment_url } (or { paid: true } when nothing is charged);
 *                        Monri returns the browser to /app/payments/monri/web-return (or /web-cancel),
 *                        which redirects to the admin panel /organizer/subscription/payment-result
 *   GET    /payment-status?order=   approved | pending | declined | cancelled (checks Monri when pending)
 *   GET    /change-log
 *   GET    /contract.pdf       the current contract (also /admin/company-subscriptions/:companyId/contract.pdf)
 */
const express = require("express");
const { sendResponse } = require("@utils/responseUtil");
const auth = require("../../../middlewares/authMiddleware");
const createRateLimiter = require("../../../helperUtils/rateLimiter");
const svc = require("./companySubscriptionService");
const { startPayment } = require("./subscriptionPayments");
const { loadPlatformDefaults } = require("./platformDefaults");

const rl = createRateLimiter("CompanySubscriptions");

function fail(res, error) {
  const statusCode = error?.statusCode || 500;
  if (statusCode >= 500) console.error("[company-subscription-api]", error);
  return sendResponse({
    res,
    statusCode,
    translationKey: error?.code || error?.message || "something_went_wrong",
    data: { code: error?.code || null, details: error?.details || {} },
  });
}

const ok = (res, data, statusCode = 200) => sendResponse({ res, statusCode, translationKey: "success", data });

function actorOf(req, role) {
  const u = req.user || {};
  return {
    userId: u.originalUserId || u._id || null,
    role,
    name: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.username || u.email || "",
  };
}

/* ----------------------------------------------------------- admin */

const admin = express.Router();
admin.use(auth);
admin.use((req, res, next) => {
  if (req.user?.userType !== "admin" && req.user?.accountState?.userType !== "admin") {
    return sendResponse({ res, statusCode: 403, translationKey: "forbidden" });
  }
  return next();
});

admin.get("/", rl, async (req, res) => {
  try {
    const { page = 1, limit = 20, status, billingState, contract, module, search } = req.query;
    return ok(res, await svc.listSubscriptions({ page: Number(page) || 1, limit: Math.min(100, Number(limit) || 20), status, billingState, contract, module, search }));
  } catch (e) {
    return fail(res, e);
  }
});

admin.get("/price-management", rl, async (req, res) => {
  try {
    return ok(res, await loadPlatformDefaults());
  } catch (e) {
    return fail(res, e);
  }
});

admin.put("/price-management", rl, async (req, res) => {
  try {
    const { SubscriptionSettings } = require("../SubscriptionSettings");
    const b = req.body || {};
    const n = (v) => (v === null || v === undefined || v === "" ? undefined : Number(v));
    const $set = {};
    if (b.prices) {
      $set.modulePricing = ["ordering", "reservations", "loyalty"].map((m) => ({ module: m, price: n(b.prices[m]) ?? 0 }));
    }
    if (b.billingSetupFee !== undefined) $set.billingSetupFee = n(b.billingSetupFee);
    if (b.svc) $set.ticketingServiceFee = { rate: n(b.svc.rate), fix: n(b.svc.fix), vat: n(b.svc.vat) };
    if (b.comm) {
      if (b.comm.ordering !== undefined) $set["commissions.orderingCommission"] = n(b.comm.ordering);
      if (b.comm.ticketing !== undefined) $set["commissions.ticketingCommission"] = n(b.comm.ticketing);
      if (b.comm.reservations !== undefined) $set["commissions.reservationCommission"] = n(b.comm.reservations);
      if (b.comm.proc !== undefined) $set["commissions.processingFee"] = n(b.comm.proc);
    }
    // Default floor & cap of every Company (each can override them in its subscription).
    // Empty clears the value: no floor, no cap.
    if (b.resFloor !== undefined) $set["commissions.reservationCommissionFloor"] = n(b.resFloor) ?? null;
    if (b.resCap !== undefined) $set["commissions.reservationCommissionCap"] = n(b.resCap) ?? null;
    if (b.allow) $set.freeAllowance = { reservations: n(b.allow.res), orders: n(b.allow.ord) };
    if (b.bundle) $set.bundleDiscounts = { twoModules: n(b.bundle[2]) ?? 0, threeModules: n(b.bundle[3]) ?? 0 };
    if (Array.isArray(b.multiOrg) && b.multiOrg.length === 6) {
      const [oneOrg, twoOrgs, threeOrgs, fourOrgs, fiveOrgs, sixPlusOrgs] = b.multiOrg.map((v) => n(v) ?? 100);
      $set.multiOrgPricing = { oneOrg, twoOrgs, threeOrgs, fourOrgs, fiveOrgs, sixPlusOrgs };
    }
    if (b.termDiscount !== undefined) $set.yearlyDiscount = { discountPercent: n(b.termDiscount) ?? 0 };
    await SubscriptionSettings.findOneAndUpdate({}, { $set }, { upsert: true, new: true, setDefaultsOnInsert: true });
    return ok(res, await loadPlatformDefaults());
  } catch (e) {
    return fail(res, e);
  }
});

admin.get("/:companyId", rl, async (req, res) => {
  try {
    const sub = await svc.loadForCompany(req.params.companyId);
    return ok(res, await svc.viewOf(sub, { role: "superadmin" }));
  } catch (e) {
    return fail(res, e);
  }
});

admin.put("/:companyId", rl, async (req, res) => {
  try {
    return ok(res, await svc.updateSubscription({ companyId: req.params.companyId, patch: req.body || {}, actor: actorOf(req, "superadmin") }));
  } catch (e) {
    return fail(res, e);
  }
});

admin.post("/:companyId/preview", rl, async (req, res) => {
  try {
    return ok(res, await svc.previewChange({ companyId: req.params.companyId, patch: req.body || {} }));
  } catch (e) {
    return fail(res, e);
  }
});

async function sendContract(res, companyId) {
  const { contractPdf } = require("./subscriptionContract");
  const { buffer, fileName } = await contractPdf(companyId);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
  return res.end(buffer);
}

admin.get("/:companyId/contract.pdf", rl, async (req, res) => {
  try {
    return await sendContract(res, req.params.companyId);
  } catch (e) {
    return fail(res, e);
  }
});

admin.get("/:companyId/change-log", rl, async (req, res) => {
  try {
    return ok(res, { rows: await svc.changeLogOf(req.params.companyId) });
  } catch (e) {
    return fail(res, e);
  }
});

/* ------------------------------------------------------- organizer */

const organizer = express.Router();
organizer.use(auth);
organizer.use(require("../../../middlewares/roleMiddleware")(["organizer", "manager"]));
const companyOf = (req) => req.user?._id;
const organizerRole = (req) => (req.user?.originalUserId ? "manager" : "organizer");

organizer.get("/", rl, async (req, res) => {
  try {
    const sub = await svc.loadForCompany(companyOf(req));
    return ok(res, await svc.viewOf(sub, { role: organizerRole(req) }));
  } catch (e) {
    return fail(res, e);
  }
});

const consentMeta = (req) => ({ ip: req.ip || null, userAgent: req.get("user-agent") || null, platform: "web" });
const { acceptPsaForSubscription } = require("./psaAcceptance");

organizer.put("/", rl, async (req, res) => {
  try {
    const patch = Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => svc.ORGANIZER_FIELDS.includes(k) || svc.ADMIN_ONLY.includes(k)));
    // A change to the plan is accepted together with the PSA and DPA (re-acceptance on change).
    // Compared with the plan in force at the next charge: a saved change already carries its PSA
    // acceptance, so sending it back (e.g. when only the renewal mode moves) asks for nothing.
    const sub = await svc.loadForCompany(companyOf(req));
    const base = svc.scheduledPlanOf(sub) || { modules: sub.modules, orgs: sub.orgs, contract: sub.contract };
    const requested = {
      modules: Array.isArray(patch.modules) ? [...new Set(patch.modules)] : base.modules,
      orgs: patch.orgs != null ? Math.max(1, Math.floor(Number(patch.orgs) || 1)) : base.orgs,
      contract: patch.contract || base.contract,
    };
    const planChanged = !svc.samePlan(requested, base);
    if (planChanged) {
      await acceptPsaForSubscription({
        accepted: req.body?.acceptPsa === true,
        userId: companyOf(req),
        context: { change: "plan", modules: patch.modules, orgs: patch.orgs, contract: patch.contract },
        meta: consentMeta(req),
      });
    }
    return ok(res, await svc.updateSubscription({ companyId: companyOf(req), patch, actor: actorOf(req, organizerRole(req)) }));
  } catch (e) {
    return fail(res, e);
  }
});

organizer.post("/preview", rl, async (req, res) => {
  try {
    return ok(res, await svc.previewChange({ companyId: companyOf(req), patch: req.body || {} }));
  } catch (e) {
    return fail(res, e);
  }
});

organizer.post("/pay", rl, async (req, res) => {
  try {
    // The first payment starts the contract: the PSA and DPA are accepted with it.
    const D = await loadPlatformDefaults();
    const due = svc.dueNow(await svc.loadForCompany(companyOf(req)), D);
    if (due.kind === "first") {
      await acceptPsaForSubscription({
        accepted: req.body?.acceptPsa === true,
        userId: companyOf(req),
        context: { change: "first_payment", amount: due.amount },
        meta: consentMeta(req),
      });
    }
    return ok(res, await startPayment({ companyId: companyOf(req), actor: actorOf(req, organizerRole(req)) }));
  } catch (e) {
    return fail(res, e);
  }
});

organizer.get("/payment-status", rl, async (req, res) => {
  try {
    const { paymentStatus } = require("./subscriptionPayments");
    return ok(res, await paymentStatus({ companyId: companyOf(req), orderNumber: req.query.order }));
  } catch (e) {
    return fail(res, e);
  }
});

organizer.get("/contract.pdf", rl, async (req, res) => {
  try {
    return await sendContract(res, companyOf(req));
  } catch (e) {
    return fail(res, e);
  }
});

organizer.get("/change-log", rl, async (req, res) => {
  try {
    return ok(res, { rows: await svc.changeLogOf(companyOf(req)) });
  } catch (e) {
    return fail(res, e);
  }
});

module.exports = { adminRouter: admin, organizerRouter: organizer };
