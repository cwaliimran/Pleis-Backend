/**
 * Subscription payments (Subscription spec v3.5 §8, §9; Monri v1.9 §5.2).
 *
 *   startPayment          Pay now: the server prices what is due (first period +
 *                         setup fee, a renewal, or a term upgrade) and opens a Monri
 *                         card session for exactly that amount
 *   applyPaidTransaction  on approval (finalizer): moves the dates, applies a pending
 *                         change or upgrade, marks the setup fee paid; once per payment
 *
 * Automatic renewal charges a stored card (merchant-initiated). The Monri account
 * does not tokenize cards yet (Monri v1.9 §10), so automatic subscriptions fall back
 * to Pay now until it does; see subscriptionBillingJob.js.
 */
const mongoose = require("mongoose");
const CompanySubscription = require("./CompanySubscription.model");
const SubscriptionChangeLog = require("./SubscriptionChangeLog.model");
const pricing = require("./subscriptionPricing");
const { loadPlatformDefaults } = require("./platformDefaults");
const svc = require("./companySubscriptionService");

const MONTHLY_TYPES = ["ordering", "reservations", "loyalty"];

/** Apply a due plan change and roll the dates (used for paid renewals and zero-price renewals). */
function renewalSet(sub, plan, paidAt) {
  const months = pricing.TERM_MONTHS[plan.contract] || 1;
  // Paid within the grace period: the dates do not change (§8) — the new period starts at the old due date.
  const periodStart = sub.nextDueAt ? new Date(sub.nextDueAt) : paidAt;
  // A change saved during grace was not part of this charge: it stays for the next one (§8).
  const keepChange = svc.changedDuringGrace(sub);
  return {
    modules: plan.modules,
    orgs: plan.orgs,
    contract: plan.contract,
    currentPeriodStart: periodStart,
    nextDueAt: pricing.addMonths(periodStart, months),
    billingState: "current",
    graceUntil: null,
    remindersSent: [],
    pendingChange: keepChange ? sub.pendingChange : null,
    pendingChangeAt: keepChange ? sub.pendingChangeAt : null,
    lastPaidAt: paidAt,
  };
}

async function startPayment({ companyId, actor, now = new Date() }) {
  const D = await loadPlatformDefaults();
  const sub = await svc.loadForCompany(companyId);
  const due = svc.dueNow(sub, D, now);
  if (due.kind === "none") svc.fail("nothing_due", 409);

  // Nothing to charge (Base only, or Ticketing with the setup fee already paid): activate at once.
  if (!(due.amount > 0)) {
    const applied = await applyPayment({ sub, kind: due.kind, plan: due.plan, setupFee: 0, paidAt: now, actor, orderNumber: null });
    return { paid: true, amount: 0, subscription: await svc.viewOf(applied, { role: actor.role, D, now }) };
  }

  const {
    getMonriCurrency,
    getMonriAuthToken,
    getMonriLanguage,
    getMonriWebReturnUrl,
    getMonriWebCancelUrl,
    getMonriBaseUrl,
  } = require("../../paymentsIntegrations/monri/monriEnv");
  const { generateDigest, createMonriCardPaymentUrl } = require("../../paymentsIntegrations/monri/monriController");
  const monriRepository = require("../../paymentsIntegrations/monri/monriRepository");

  const orderNumber = String(new mongoose.Types.ObjectId());
  const amountMinor = Math.round(due.amount * 100);
  const currency = getMonriCurrency();
  const setupFee = (due.lines.find((l) => l.label === "Billing setup fee") || {}).amount || 0;
  const plan = due.plan || svc.planOf(sub);
  await monriRepository.createTransaction({
    orderNumber,
    amount: amountMinor,
    currency,
    orderType: "subscription",
    userId: sub.companyId,
    subscriptionTypes: (plan.modules || []).filter((m) => MONTHLY_TYPES.includes(m)),
    status: "pending",
    paymentMethod: "card",
    subscriptionPayment: {
      companyId: sub.companyId,
      kind: due.kind,
      periodAmount: due.kind === "upgrade" ? 0 : pricing.eur(due.amount - setupFee),
      setupFee,
      upCharge: due.kind === "upgrade" ? sub.pendingUpgrade.upCharge : 0,
      monthsLeft: due.kind === "upgrade" ? sub.pendingUpgrade.monthsLeft : 0,
      plan: { modules: plan.modules, orgs: plan.orgs, contract: plan.contract },
    },
  });
  await CompanySubscription.updateOne({ _id: sub._id }, { $set: { openPaymentOrderNumber: orderNumber } });

  const { User } = require("@UsersModel");
  const holder = await User.findById(sub.companyId).select("firstName lastName email").lean();
  const session = {
    authenticity_token: getMonriAuthToken(),
    transaction_type: "purchase",
    order_number: orderNumber,
    order_info: `Pleis subscription · ${due.kind}`,
    amount: String(amountMinor),
    currency,
    language: getMonriLanguage(),
    digest: generateDigest({ orderNumber, amount: String(amountMinor), currency }),
    // A web payment: Monri returns the browser to the backend, which sends it on to the admin panel.
    success_url_override: getMonriWebReturnUrl(),
    cancel_url_override: getMonriWebCancelUrl(),
    supported_payment_methods: "card",
    ch_full_name: [holder?.firstName, holder?.lastName].filter(Boolean).join(" "),
    ch_email: holder?.email || "",
    form_action: `${getMonriBaseUrl()}/v2/form`,
  };
  const paymentUrl = await createMonriCardPaymentUrl(session);
  return { paid: false, orderNumber, amount: due.amount, kind: due.kind, lines: due.lines, payment_url: paymentUrl };
}

/** Change the subscription for one approved payment (or a zero-price activation). */
async function applyPayment({ sub, kind, plan, setupFee, paidAt, actor = { role: "system" }, orderNumber }) {
  const D = await loadPlatformDefaults();
  const $set = { openPaymentOrderNumber: null };
  // The billing setup fee is a persisted fact: paid once per Company (§4).
  if (setupFee > 0 && !sub.billingSetupPaidAt) $set.billingSetupPaidAt = paidAt;
  if (kind === "upgrade") {
    Object.assign($set, {
      modules: plan.modules,
      orgs: plan.orgs,
      pendingUpgrade: null,
      lastPaidAt: paidAt,
    });
  } else if (kind === "first") {
    const months = pricing.TERM_MONTHS[plan.contract] || 1;
    Object.assign($set, {
      modules: plan.modules,
      orgs: plan.orgs,
      contract: plan.contract,
      status: "Active",
      startDate: sub.startDate && sub.status === "Active" ? sub.startDate : paidAt,
      currentPeriodStart: paidAt,
      nextDueAt: pricing.addMonths(paidAt, months),
      billingState: "current",
      graceUntil: null,
      remindersSent: [],
      pendingChange: null,
      pendingChangeAt: null,
      pendingUpgrade: null,
      lastPaidAt: paidAt,
    });
  } else {
    Object.assign($set, renewalSet(sub, plan, paidAt));
  }
  const updated = await CompanySubscription.findOneAndUpdate({ _id: sub._id }, { $set }, { new: true }).lean();
  await SubscriptionChangeLog.create({
    subscriptionId: sub._id,
    companyId: sub.companyId,
    changeTypes: ["payment", ...(kind === "upgrade" ? ["modules"] : [])],
    actor: { userId: actor.userId || null, role: actor.role || "system", name: actor.name || "" },
    before: { modules: sub.modules, orgs: sub.orgs, contract: sub.contract, nextDueAt: sub.nextDueAt, billingState: sub.billingState },
    after: { modules: updated.modules, orgs: updated.orgs, contract: updated.contract, nextDueAt: updated.nextDueAt, billingState: updated.billingState, kind },
    monthlyBefore: pricing.monthlyPrice(svc.planOf(sub), D, sub.lowered),
    monthlyAfter: pricing.monthlyPrice(svc.planOf(updated), D, updated.lowered),
    effectiveFrom: paidAt,
    orderNumber,
  });
  await svc.mirrorToUser(updated, D);
  return updated;
}

/** Finalizer hook: the Monri payment of a subscription was approved. Idempotent. */
async function applyPaidTransaction(orderNumber, { now = new Date() } = {}) {
  const MonriTransaction = require("../../paymentsIntegrations/monri/MonriTransaction");
  const tx = await MonriTransaction.findOneAndUpdate(
    { orderNumber: String(orderNumber), "subscriptionPayment.kind": { $ne: null }, "subscriptionPayment.appliedAt": null },
    { $set: { "subscriptionPayment.appliedAt": now } },
    { new: true },
  ).lean();
  if (!tx) return { skipped: "already_applied_or_not_company_subscription" };
  const p = tx.subscriptionPayment;
  const sub = await CompanySubscription.findOne({ companyId: p.companyId }).lean();
  if (!sub) return { skipped: "subscription_not_found" };
  const updated = await applyPayment({ sub, kind: p.kind, plan: p.plan, setupFee: p.setupFee, paidAt: now, orderNumber: tx.orderNumber });
  const LABEL = { ordering: "Ordering", reservations: "Reservations", ticketing: "Ticketing", loyalty: "Loyalty" };
  const names = (mods) => (mods || []).map((m) => LABEL[m]).join(", ") || "Pleis Base";
  const added = (p.plan.modules || []).filter((m) => !(sub.modules || []).includes(m));
  const months = pricing.TERM_MONTHS[p.plan.contract] || 1;
  return {
    applied: true,
    kind: p.kind,
    companyId: String(sub.companyId),
    nextDueAt: updated.nextDueAt,
    ledger: {
      type: p.kind === "first" ? "first_payment" : p.kind,
      description:
        p.kind === "upgrade"
          ? `Upgrade · ${names(added)} · ${p.monthsLeft} months`
          : `${p.kind === "first" ? "First payment" : "Renewal"} · ${names(p.plan.modules)} · ${months === 1 ? "1 month" : `${months} months`}${p.setupFee > 0 ? " + billing setup fee" : ""}`,
      periodStart: p.kind === "upgrade" ? now : updated.currentPeriodStart,
      periodEnd: updated.nextDueAt,
      contract: p.plan.contract,
      modules: p.plan.modules,
    },
  };
}

/**
 * Result of a subscription payment for the admin panel result page. A payment still
 * pending is checked with Monri now (and applied when captured).
 */
async function paymentStatus({ companyId, orderNumber }) {
  const MonriTransaction = require("../../paymentsIntegrations/monri/MonriTransaction");
  let tx = await MonriTransaction.findOne({ orderNumber: String(orderNumber || ""), orderType: "subscription" }).lean();
  if (!tx || String(tx.subscriptionPayment?.companyId || tx.userId) !== String(companyId)) svc.fail("payment_not_found", 404);
  if (tx.status === "pending") {
    try {
      const { checkPaymentStatusNow } = require("../../paymentsIntegrations/monri/monriReconcileService");
      await checkPaymentStatusNow(tx);
    } catch (err) {
      console.error("[subscription-payment] status check", orderNumber, err.message);
    }
    tx = await MonriTransaction.findOne({ _id: tx._id }).lean();
  }
  // Approved at Monri but not applied yet (callback still on its way): apply now, once.
  if (tx.status === "paid" && !tx.subscriptionPayment?.appliedAt) {
    await applyPaidTransaction(tx.orderNumber).catch((err) => console.error("[subscription-payment] apply", err.message));
    tx = await MonriTransaction.findOne({ _id: tx._id }).lean();
  }
  const result =
    tx.status === "paid" ? "approved" : tx.status === "pending" ? "pending" : tx.status === "cancelled" ? "cancelled" : "declined";
  return {
    result,
    orderNumber: tx.orderNumber,
    amount: Math.round(Number(tx.amount || 0)) / 100,
    kind: tx.subscriptionPayment?.kind || null,
    applied: Boolean(tx.subscriptionPayment?.appliedAt),
  };
}

module.exports = { startPayment, applyPayment, applyPaidTransaction, renewalSet, paymentStatus };
