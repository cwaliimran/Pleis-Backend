/**
 * Subscription spec v3.5 / prototype v3.5 scenario test on a dedicated QA organizer
 * (qa.sub.v35@pleis.test, left in the DB). Local database only. Monri is simulated
 * (the payment session URL is stubbed; approvals go through applyPaidTransaction, the
 * same code the finalizer runs); emails are captured, not sent.
 *
 *   NODE_PATH=$(pwd)/node_modules node backend/scripts/verifySubscriptionFlows.js
 */
require("dotenv").config({ path: ".env.dev" });
require("module-alias/register");
const mongoose = require("mongoose");

const DB = process.env.VERIFY_DB || "mongodb://127.0.0.1:27017/pleis-prod-v5";
const EMAIL = "qa.sub.v35@pleis.test";
let failed = 0;
let passed = 0;
const check = (label, ok, info = "") => {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${info !== "" ? ` — ${typeof info === "string" ? info : JSON.stringify(info)}` : ""}`);
};
const section = (t) => console.log(`\n== ${t}`);
const day = 86400000;

(async () => {
  if (!/127\.0\.0\.1|localhost/.test(DB)) throw new Error("local database only");
  await mongoose.connect(DB);
  const db = mongoose.connection.db;
  const ObjectId = mongoose.Types.ObjectId;

  // Simulations: Monri session URL, emails.
  const monri = require("../commonModules/paymentsIntegrations/monri/monriController");
  monri.createMonriCardPaymentUrl = async () => "https://ipgtest.monri.com/v2/payment/QA/form";
  const emails = [];
  require("../helperUtils/emailUtil").sendEmailViaMailgun = async (to, subject, html) => {
    emails.push({ to, subject, html });
    return { success: true };
  };

  const C = "../commonModules/subscriptions/company/";
  const svc = require(C + "companySubscriptionService");
  const pay = require(C + "subscriptionPayments");
  const job = require(C + "subscriptionBillingJob");
  const P = require(C + "subscriptionPricing");
  const { loadPlatformDefaults } = require(C + "platformDefaults");
  const CompanySubscription = require(C + "CompanySubscription.model");
  const { resolveRates } = require("../commonModules/paymentsIntegrations/ledger/rateResolver");
  const { computeServiceFeeCents } = require("../config/CONSTANTS");
  const D = await loadPlatformDefaults();

  // QA organizer (kept in the DB).
  let user = await db.collection("users").findOne({ email: EMAIL });
  if (!user) {
    const _id = new ObjectId();
    await db.collection("users").insertOne({
      _id,
      email: EMAIL,
      publicId: `qa-sub-v35-${_id}`,
      username: "qa.sub.v35",
      firstName: "QA",
      lastName: "Subscriptions",
      accountState: { userType: "organizer", status: "active", profileCompleted: true, reason: "" },
      companyDetails: { name: "QA Subscriptions d.o.o.", oib: "12345678903" },
      activeSubscription: { subscriptionTypes: ["free"], status: "active", numberOfOrganizations: 1, pricingPlan: "monthly" },
      qaTag: "qa-subscriptions-v35",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    user = await db.collection("users").findOne({ _id });
  }
  const CO = String(user._id);
  const SA = { role: "superadmin", userId: "6aab7ba33b9b64b16deb5d5a", name: "QA Admin" };
  const ORG = { role: "organizer", userId: CO, name: "QA Organizer" };

  const FRESH = {
    modules: [], orgs: 1, contract: "monthly", renewalMode: "manual", status: "Active", billingState: "current",
    startDate: null, currentPeriodStart: null, nextDueAt: null, graceUntil: null, remindersSent: [],
    px: { ordering: null, reservations: null, loyalty: null, billing: null },
    comm: { ordering: null, ticketing: null, reservations: null, proc: null },
    svc: { rate: null, fix: null, vat: null }, allow: { res: null, ord: null },
    lowered: { pct: 0, setBy: null, setAt: null, reason: "" },
    billingSetupPaidAt: null, pendingChange: null, pendingChangeAt: null, pendingUpgrade: null,
    openPaymentOrderNumber: null, lastPaidAt: null, cardTokenEncrypted: null,
  };
  await svc.loadForCompany(CO);
  const fresh = async (extra = {}) => {
    await CompanySubscription.updateOne({ companyId: CO }, { $set: { ...FRESH, ...extra } });
    return CompanySubscription.findOne({ companyId: CO }).lean();
  };
  const get = () => CompanySubscription.findOne({ companyId: CO }).lean();
  const edit = (patch, actor = ORG, now = new Date()) => svc.updateSubscription({ companyId: CO, patch, actor, now });
  const gate = async () => (await db.collection("users").findOne({ _id: new ObjectId(CO) })).activeSubscription;
  /** Pay now, approved by Monri (simulated), at `now`. */
  const payNow = async (now = new Date()) => {
    const started = await pay.startPayment({ companyId: CO, actor: ORG, now });
    if (started.paid) return { started, applied: { applied: true, kind: "zero" } };
    await db.collection("monritransactions").updateOne({ orderNumber: started.orderNumber }, { $set: { status: "paid" } });
    const applied = await pay.applyPaidTransaction(started.orderNumber, { now });
    return { started, applied };
  };
  const fail = async (fn) => {
    try {
      await fn();
      return null;
    } catch (e) {
      return e.code || e.message;
    }
  };

  /* -------------------------------------------------------------- §1, §6 */
  section("§1 / §6 pricing model and calculation order");
  const m = (modules, orgs = 1, contract = "monthly", px = {}) => P.monthlyPrice({ modules, orgs, contract, px }, D);
  check("Pleis Base is free", m([]) === 0);
  check("Ordering €5, Reservations €15, Loyalty €10 (with a transaction module)", m(["ordering"]) === 5 && m(["reservations"]) === 15);
  check("Ticketing has no monthly fee and does not count for the bundle", m(["ticketing"]) === 0 && m(["ordering", "ticketing"]) === 5);
  check("Bundle 2 modules −10 %: Ordering + Reservations = €18.00", m(["ordering", "reservations"]) === 18);
  check("Bundle 3 modules −15 %: + Loyalty = €25.50", m(["ordering", "reservations", "loyalty"]) === 25.5);
  const ladder = [1, 2, 3, 4, 5, 6, 7].map((n) => m(["ordering"], n));
  check("Multi-org ladder 100/95/90/85/80/75 %, 6+ stays 75 %", JSON.stringify(ladder) === JSON.stringify([5, 9.5, 13.5, 17, 20, 22.5, 26.25]), ladder);
  check("Term discount 10 %, Annual and Two-year alike", m(["ordering", "reservations"], 1, "annual") === 16.2 && m(["ordering", "reservations"], 1, "twoyear") === 16.2);
  check("Period amount: annual 12 × 16.20, two-year 24 × 16.20",
    P.periodAmount({ modules: ["ordering", "reservations"], orgs: 1, contract: "annual" }, D) === 194.4 &&
      P.periodAmount({ modules: ["ordering", "reservations"], orgs: 1, contract: "twoyear" }, D) === 388.8);
  check("Order: bundle → multi-org → term (O+R, 2 orgs, annual = €30.78)", m(["ordering", "reservations"], 2, "annual") === 30.78);
  check("px override replaces the module price (Ordering €3)", m(["ordering"], 1, "monthly", { ordering: 3 }) === 3);
  await fresh();
  check("Loyalty needs a transaction module", (await fail(() => edit({ modules: ["loyalty"], acceptPsa: true }))) === "loyalty_needs_transaction_module");

  /* ------------------------------------------------------------------ §6.1 */
  section("§6.1 lowered price");
  await fresh({ modules: ["ordering", "reservations"] });
  check("Final amount needs a reason", (await fail(() => edit({ finalAmount: 12 }, SA))) === "reason_required");
  let r = await edit({ finalAmount: 12, reason: "QA 6.1" }, SA);
  check("Final 12.00 of 18.00 is stored as 33.33 %", r.subscription.price.loweredPct === 33.33 && r.subscription.price.monthly === 12, r.subscription.price);
  r = await edit({ modules: ["ordering", "reservations", "loyalty"] }, SA);
  check("Loyalty added carries the discount: €17.00", r.subscription.price.monthly === 17);
  r = await edit({ modules: ["ordering"] }, SA);
  check("Reservations and Loyalty removed: €3.33", r.subscription.price.monthly === 3.33);
  r = await edit({ modules: ["ordering", "reservations"], finalAmount: 18, reason: "back to calculated" }, SA);
  check("Final amount = calculated price removes the lowering", r.subscription.price.loweredPct === 0 && r.subscription.price.monthly === 18);
  r = await edit({ finalAmount: 9, reason: "new amount" }, SA);
  check("A new final amount replaces the percentage (9 of 18 = 50 %)", r.subscription.price.loweredPct === 50);
  const loweredLog = await db.collection("subscriptionchangelogs").findOne({ companyId: new ObjectId(CO), changeTypes: "lowered_price" }, { sort: { createdAt: -1 } });
  check("Audit row: actor, old and new value, reason", loweredLog?.actor?.role === "superadmin" && loweredLog?.reason === "new amount" && loweredLog?.before?.lowered?.pct === 0 && loweredLog?.after?.lowered?.pct === 50);

  /* ---------------------------------------------------------- §4, §3, §8 */
  section("§4 billing setup fee, §3 term dates, §8 first payment");
  await fresh();
  r = await payNow();
  let s = await get();
  check("Base only: nothing to pay, activated, setup fee never charged", r.started.paid === true && Boolean(s.startDate) && !s.billingSetupPaidAt);
  await fresh();
  await edit({ modules: ["ordering"], acceptPsa: true });
  let due = svc.dueNow(await get(), D);
  check("First payment = first period + billing setup fee (5 + 39)", due.kind === "first" && due.amount === 44, due);
  await fresh({ modules: ["ordering"], orgs: 3 });
  check("Setup fee does not scale with organizations", svc.dueNow(await get(), D).lines.find((l) => /setup/i.test(l.label))?.amount === 39);
  await fresh({ modules: ["ticketing"] });
  check("Ticketing only: first payment is the setup fee alone (€39)", svc.dueNow(await get(), D).amount === 39);
  await fresh({ modules: ["ordering"], px: { ...FRESH.px, billing: 0 } });
  check("px.billing = 0 waives the setup fee", svc.dueNow(await get(), D).amount === 5);
  await fresh({ modules: ["ordering"], px: { ...FRESH.px, billing: 25 } });
  check("px.billing = 25 replaces the default", svc.dueNow(await get(), D).amount === 30);
  const t0 = new Date("2026-03-15T10:00:00Z");
  await fresh({ modules: ["ordering"] });
  r = await payNow(t0);
  s = await get();
  check("Start date set at the first approved payment", s.startDate?.getTime() === t0.getTime());
  check("Next due = start + 1 month (monthly)", s.nextDueAt?.toISOString().slice(0, 10) === "2026-04-15", s.nextDueAt);
  check("Billing setup fee persisted as paid", Boolean(s.billingSetupPaidAt));
  check("Module gating mirrored on the user", JSON.stringify((await gate()).subscriptionTypes) === JSON.stringify(["ordering"]));
  for (const [contract, ym] of [["annual", "2027-03-15"], ["twoyear", "2028-03-15"]]) {
    await fresh({ modules: ["ordering"], contract });
    await payNow(t0);
    check(`Next due = start + ${contract === "annual" ? 12 : 24} months (${contract})`, (await get()).nextDueAt.toISOString().slice(0, 10) === ym);
  }
  // downgrade to Base, then re-upgrade: no second setup fee
  await fresh({ modules: ["ordering"] });
  await payNow(t0);
  await CompanySubscription.updateOne({ companyId: CO }, { $set: { modules: [], status: "Inactive" } });
  await edit({ modules: ["reservations"], acceptPsa: true });
  due = svc.dueNow(await get(), D);
  check("Downgrade → re-upgrade: the setup fee is not charged twice", due.amount === 15 && !due.lines.some((l) => /setup/i.test(l.label)), due);
  // a second payment module added later: no setup fee again
  await fresh({ modules: ["ordering"] });
  await payNow(t0);
  await edit({ modules: ["ordering", "ticketing"], acceptPsa: true }, ORG, new Date("2026-03-20T10:00:00Z"));
  check("Second payment module: no setup fee on the next charge", !svc.dueNow(await get(), D, new Date("2026-04-16T10:00:00Z")).lines.some((l) => /setup/i.test(l.label)));
  // Base-only start, payment module added on a monthly contract: setup rides on the next charge
  await fresh();
  await payNow(t0);
  await CompanySubscription.updateOne({ companyId: CO }, { $set: { nextDueAt: new Date("2026-04-15T10:00:00Z") } });
  await edit({ modules: ["ordering"], acceptPsa: true }, ORG, new Date("2026-03-20T10:00:00Z"));
  due = svc.dueNow(await get(), D, new Date("2026-04-16T10:00:00Z"));
  check("Monthly: the first setup fee rides on the next charge (5 + 39)", due.kind === "renewal" && due.amount === 44, due);
  // admin back-dating
  await fresh({ modules: ["ordering"] });
  await edit({ startDate: "2025-01-10T00:00:00Z" }, SA, new Date("2026-03-20T10:00:00Z"));
  s = await get();
  check("Admin back-dates the start: the current period contains today",
    s.currentPeriodStart.toISOString().slice(0, 10) === "2026-03-10" && s.nextDueAt.toISOString().slice(0, 10) === "2026-04-10", [s.currentPeriodStart, s.nextDueAt]);

  /* ------------------------------------------------------------- §5, §7 */
  section("§5 / §7 roles and the override layer");
  await fresh({ modules: ["ordering", "ticketing"] });
  for (const f of ["px", "comm", "svc", "allow", "finalAmount", "status", "startDate"]) {
    check(`Organizer cannot change ${f}`, (await fail(() => edit({ [f]: f === "status" ? "Inactive" : f === "startDate" ? "2026-01-01" : f === "finalAmount" ? 1 : { ordering: 1 } }))) === "field_admin_only");
  }
  r = await edit({ renewalMode: "automatic" });
  check("Organizer changes the renewal mode", r.subscription.renewalMode === "automatic");
  await edit({ comm: { ordering: 4, ticketing: 0 }, svc: { rate: 2, fix: 0.5, vat: 25 }, allow: { res: 10, ord: 20 }, reason: "QA overrides" }, SA);
  const orgView = await svc.viewOf(await get(), { role: "organizer" });
  const adminView = await svc.viewOf(await get(), { role: "superadmin" });
  check("Organizer sees effective values, never the raw override layer", orgView.overrides === null && orgView.effective.comm.ordering === 4 && orgView.effective.comm.reservations === D.comm.reservations);
  check("Admin sees the raw overrides (empty = inherit)", adminView.overrides.comm.ordering === 4 && adminView.overrides.comm.reservations === null);
  const rt = await resolveRates({ module: "TICKETING", companyId: CO });
  const ro = await resolveRates({ module: "ORDERING", companyId: CO });
  check("Override reaches transaction rates; 0 = not charged (not inherited)", ro.commission === 0.04 && rt.commission === 0 && ro.source === "company_override", { ro: ro.commission, rt: rt.commission });
  check("Ticketing service fee per Company: (2 % × 20 + 0.50) × 1.25 = €1.13", computeServiceFeeCents(2000, (await svc.serviceFeeFor(CO))) === 113);
  check("Default service fee: (3 % × 20 + 0.70) × 1.25 = €1.63 (Payout v16 example)", computeServiceFeeCents(2000, D.svc) === 163);
  check("Rates change needs a reason", (await fail(() => edit({ comm: { ordering: 5 } }, SA))) === "reason_required");

  /* ------------------------------------------------------------------ §2.1 */
  section("§2.1 change log");
  await fresh({ modules: ["ordering"] });
  await payNow(t0);
  await edit({ modules: ["ordering", "reservations"], acceptPsa: true }, ORG, new Date("2026-03-20T10:00:00Z"));
  const ch = await db.collection("subscriptionchangelogs").findOne({ companyId: new ObjectId(CO), changeTypes: "modules", "actor.role": "organizer" }, { sort: { createdAt: -1 } });
  check("Row: actor and role, only the moved fields, price before/after, effective from the next due",
    ch?.actor?.role === "organizer" && Object.keys(ch.after).includes("pendingChange") && !Object.keys(ch.after).includes("renewalMode") &&
      ch.monthlyBefore === 5 && ch.monthlyAfter === 18 && ch.effectiveFrom?.toISOString().slice(0, 10) === "2026-04-15", { before: ch?.monthlyBefore, after: ch?.monthlyAfter, from: ch?.effectiveFrom });
  const payRow = await db.collection("subscriptionchangelogs").findOne({ companyId: new ObjectId(CO), changeTypes: "payment" }, { sort: { createdAt: -1 } });
  check("Payment row carries the payment's order number", Boolean(payRow?.orderNumber));

  /* ------------------------------------------------------------------- §9 */
  section("§9 changes mid period");
  // monthly up and down
  await fresh({ modules: ["ordering"] });
  await payNow(t0);
  let q = await svc.previewChange({ companyId: CO, patch: { modules: ["ordering", "reservations"] }, now: new Date("2026-03-20T10:00:00Z") });
  check("Monthly upgrade: nothing charged now, applies from the next due", q.whenCharged === "next_due" && q.quote.dueNow === 0);
  r = await edit({ modules: ["ordering", "reservations"], acceptPsa: true }, ORG, new Date("2026-03-20T10:00:00Z"));
  check("…saved as a pending change, modules unchanged until then", !r.needsPayment && JSON.stringify(r.subscription.plan.modules) === '["ordering"]' && r.subscription.due.kind === "none");
  due = svc.dueNow(await get(), D, new Date("2026-04-15T12:00:00Z"));
  check("…the renewal charges the new price (€18)", due.kind === "renewal" && due.amount === 18, due);
  r = await payNow(new Date("2026-04-15T12:00:00Z"));
  s = await get();
  check("…after paying: Reservations active, next due one term on", JSON.stringify(s.modules) === '["ordering","reservations"]' && s.nextDueAt.toISOString().slice(0, 10) === "2026-05-15" && !s.pendingChange);
  await edit({ modules: ["ordering"], acceptPsa: true }, ORG, new Date("2026-04-20T10:00:00Z"));
  check("Monthly downgrade waits for the next due as well", svc.dueNow(await get(), D, new Date("2026-05-15T12:00:00Z")).amount === 5);
  await fresh({ modules: ["ordering"] });
  await payNow(t0);
  await edit({ contract: "annual", acceptPsa: true }, ORG, new Date("2026-03-20T10:00:00Z"));
  due = svc.dueNow(await get(), D, new Date("2026-04-15T12:00:00Z"));
  check("Monthly → Annual: applies from the next renewal (12 × 4.50 = €54)", due.amount === 54, due);
  // term upgrade (§9 example)
  await fresh({ modules: ["ordering", "reservations"], orgs: 2, contract: "annual" });
  await payNow(new Date("2026-06-15T00:00:00Z"));
  q = await svc.previewChange({ companyId: CO, patch: { modules: ["ordering", "reservations", "loyalty"] }, now: new Date("2026-10-22T10:00:00Z") });
  check("Term upgrade preview: 30.78 → 43.61, 8 months, €102.64 now", q.nowMonthly === 30.78 && q.afterMonthly === 43.61 && q.quote.monthsLeft === 8 && q.quote.dueNow === 102.64 && q.whenCharged === "now", q.quote);
  r = await edit({ modules: ["ordering", "reservations", "loyalty"], acceptPsa: true }, ORG, new Date("2026-10-22T10:00:00Z"));
  check("…needs payment; not active before it", r.needsPayment && !r.subscription.plan.modules.includes("loyalty") && r.subscription.due.kind === "upgrade");
  await payNow(new Date("2026-10-22T10:05:00Z"));
  s = await get();
  check("…active after approval; the due date does not move", s.modules.includes("loyalty") && s.nextDueAt.toISOString().slice(0, 10) === "2027-06-15" && !s.pendingUpgrade);
  // term: orgs increase is an upgrade; downgrade, orgs reduction and interval change wait
  q = await svc.previewChange({ companyId: CO, patch: { orgs: 3 }, now: new Date("2026-10-23T10:00:00Z") });
  check("Term: more organizations is an upgrade charged now", q.whenCharged === "now" && q.quote.dueNow > 0);
  for (const [label, patch] of [["downgrade", { modules: ["ordering"] }], ["fewer organizations", { orgs: 1 }], ["interval change", { contract: "monthly" }]]) {
    q = await svc.previewChange({ companyId: CO, patch, now: new Date("2026-10-23T10:00:00Z") });
    check(`Term ${label}: nothing now, at the next renewal`, q.whenCharged === "next_due" && q.quote.dueNow === 0);
  }
  // term upgrade with the setup fee falling due (Base-only start on an annual contract)
  await fresh({ contract: "annual" });
  await payNow(new Date("2026-06-15T00:00:00Z"));
  q = await svc.previewChange({ companyId: CO, patch: { modules: ["ordering"] }, now: new Date("2026-10-22T10:00:00Z") });
  check("Term upgrade + first payment module: setup fee charged with it", q.quote.dueNow === P.eur(4.5 * 8 + 39), q.quote);

  /* ------------------------------------------------------------------- §8 */
  section("§8 renewal, grace, reminders, end");
  await fresh({ modules: ["ordering", "reservations"] });
  await payNow(t0); // next due 2026-04-15 10:00Z
  const dueAt = (await get()).nextDueAt;
  const at = (n, h = 6) => new Date(dueAt.getTime() + n * day + (h - 10) * 3600000);
  emails.length = 0;
  let sum = await job.runSubscriptionBilling({ now: at(1, 6) });
  s = await get();
  check("Not paid on the due date: past due, grace = due + 10 days", s.billingState === "past_due" && s.graceUntil.getTime() === dueAt.getTime() + 10 * day);
  check("Modules stay active during grace (gating unchanged)", (await gate()).subscriptionTypes.includes("ordering") && s.status === "Active");
  check("Pay now shows the unpaid period", svc.dueNow(s, D, at(1)).kind === "renewal" && svc.dueNow(s, D, at(1)).amount === 18);
  for (const n of [2, 3, 4, 5, 6, 7, 8, 9]) await job.runSubscriptionBilling({ now: at(n, 7) });
  check("Reminders on days 1, 5 and 9 — three emails", emails.length === 3, emails.map((e) => e.subject));
  check("Manual mode: no declined-card line", emails.every((e) => !/could not charge the card/i.test(e.html)));
  await job.runSubscriptionBilling({ now: at(9, 20) });
  check("A reminder day is never sent twice", emails.length === 3);
  await job.runSubscriptionBilling({ now: at(10, 7) });
  check("Day 10 (grace_until) is the last day: still active", (await get()).status === "Active");
  await job.runSubscriptionBilling({ now: at(11, 7) });
  s = await get();
  check("Not paid by grace_until: Inactive, paid modules off, Base stays", s.status === "Inactive" && JSON.stringify((await gate()).subscriptionTypes) === '["free"]');
  check("…the screen becomes choose a plan (a first payment again)", svc.dueNow(s, D).kind === "first");
  // automatic mode: declined-card line; no stored card → grace like manual
  await fresh({ modules: ["ordering"], renewalMode: "automatic" });
  await payNow(t0);
  emails.length = 0;
  await job.runSubscriptionBilling({ now: at(1, 7) });
  s = await get();
  check("Automatic without a stored card (no Monri tokenization): grace, not charged", s.billingState === "past_due");
  check("Automatic mode reminder carries the declined-card line", emails.length === 1 && /could not charge the card/i.test(emails[0].html));
  // paid within grace: dates unchanged, reminders stop
  await fresh({ modules: ["ordering"] });
  await payNow(t0);
  emails.length = 0;
  await job.runSubscriptionBilling({ now: at(1, 7) });
  await payNow(at(3, 12));
  s = await get();
  check("Paid within grace: the dates do not change (period from the old due date)", s.billingState === "current" && s.currentPeriodStart.getTime() === dueAt.getTime() && s.nextDueAt.toISOString().slice(0, 10) === "2026-05-15");
  await job.runSubscriptionBilling({ now: at(5, 7) });
  await job.runSubscriptionBilling({ now: at(9, 7) });
  check("Paying stops the reminders", emails.length === 1);
  // change during grace: the unpaid period keeps the old plan
  await fresh({ modules: ["ordering"] });
  await payNow(t0);
  await job.runSubscriptionBilling({ now: at(1, 7) });
  await edit({ modules: ["ordering", "reservations"], acceptPsa: true }, ORG, at(2, 12));
  due = svc.dueNow(await get(), D, at(2, 13));
  check("Change during grace: the unpaid charge stays at the old price (€5)", due.amount === 5, due);
  await payNow(at(2, 14));
  s = await get();
  check("…and the change applies at the following charge", JSON.stringify(s.modules) === '["ordering"]' && JSON.stringify(s.pendingChange?.modules) === '["ordering","reservations"]' &&
    svc.dueNow(s, D, new Date(s.nextDueAt.getTime() + day)).amount === 18);
  // zero-price period rolls on its own
  await fresh({ modules: ["ticketing"] });
  await payNow(t0);
  await job.runSubscriptionBilling({ now: at(1, 7) });
  s = await get();
  check("A €0 period (Ticketing only, setup paid) rolls on its own", s.billingState === "current" && s.nextDueAt.toISOString().slice(0, 10) === "2026-05-15");
  // renewal mode switch any time
  await fresh({ modules: ["ordering"] });
  await payNow(t0);
  r = await edit({ renewalMode: "automatic" });
  check("Renewal mode can be switched at any time (no charge)", r.subscription.renewalMode === "automatic" && !r.needsPayment);

  /* ----------------------------------------------------------------- §10 */
  section("§10 organizer screen, contract, Subscription transactions");
  await fresh({ modules: ["ordering", "reservations"] });
  await payNow(t0);
  const ov = await svc.viewOf(await get(), { role: "organizer" });
  check("Organizer view: plan, price, rates, billing, contract number", ov.price.monthly === 18 && ov.effective.comm && ov.nextDueAt && ov.contractNumber && ov.price.billingSetupPaidAt);
  const { contractHtml } = require(C + "subscriptionContract");
  const html = await contractHtml(CO);
  check("Contract: parties, plan, price, terms, agreements", /QA Subscriptions/.test(html) && /Ordering, Reservations/.test(html) && /Processing fee/.test(html) && /Partner Service Agreement/.test(html));
  const hist = require("../commonModules/paymentsIntegrations/ledger/moduleHistory/subscriptionHistory");
  const orgList = await hist.list({ isSuperAdmin: false, companyOrganizer: CO }, {});
  check("Organizer list: own rows only, no company filter", (orgList.rows || []).every((x) => x.companyId === CO) && !(orgList.facets?.company?.length));
  const saList = await hist.list({ isSuperAdmin: true }, {});
  check("Superadmin list: every company, company filter offered", (saList.facets?.company || []).length >= 1);

  /* ------------------------------------------------------------- admin list */
  section("Admin list (Manage Subscriptions)");
  await fresh({ modules: ["ordering"], contract: "annual", billingState: "past_due", startDate: t0, nextDueAt: new Date("2027-03-15") });
  const l1 = await svc.listSubscriptions({ search: "qa.sub.v35" });
  const l2 = await svc.listSubscriptions({ search: "qa.sub.v35", billingState: "past_due", contract: "annual", module: "ordering", status: "Active" });
  const l3 = await svc.listSubscriptions({ search: "qa.sub.v35", contract: "monthly" });
  check("Search and the status / billing state / contract / module filters", l1.items.length === 1 && l2.items.length === 1 && l3.items.length === 0);

  await fresh();
  console.log(`\n${passed} passed, ${failed} failed`);
  await mongoose.disconnect();
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
