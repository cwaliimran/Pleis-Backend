/**
 * Daily subscription billing (Subscription spec v3.5 §8; Monri v1.9 §5.2). Runs on the
 * worker after 06:00 Europe/Zagreb; safe to run more often (every step is idempotent).
 *
 *   due today      price 0 → the period rolls on its own
 *                  automatic with a stored card → charge once (not retried); declined or
 *                  no tokenization yet → grace
 *                  manual → grace: past_due, grace_until = due date + 10 days
 *   reminders      days 1, 5 and 9 of the grace period (day 1 = the day after the due date)
 *   grace over     not paid by grace_until → Inactive, paid modules off, Pleis Base stays
 */
const fs = require("fs");
const path = require("path");
const moment = require("moment-timezone");
const CompanySubscription = require("./CompanySubscription.model");
const SubscriptionChangeLog = require("./SubscriptionChangeLog.model");
const pricing = require("./subscriptionPricing");
const { loadPlatformDefaults } = require("./platformDefaults");
const svc = require("./companySubscriptionService");
const { renewalSet } = require("./subscriptionPayments");

const TZ = "Europe/Zagreb";
const REMINDER_DAYS = [1, 5, 9];
const autoChargeEnabled = () => process.env.MONRI_SUBSCRIPTION_AUTO_CHARGE_ENABLED === "true";

const zagrebDay = (d) => moment(d).tz(TZ).startOf("day");
const graceDayOf = (nextDueAt, now) => zagrebDay(now).diff(zagrebDay(nextDueAt), "days");

async function log(sub, changeTypes, after, reason = "") {
  await SubscriptionChangeLog.create({
    subscriptionId: sub._id,
    companyId: sub.companyId,
    changeTypes,
    actor: { role: "system" },
    before: { status: sub.status, billingState: sub.billingState, nextDueAt: sub.nextDueAt, graceUntil: sub.graceUntil },
    after,
    effectiveFrom: new Date(),
    reason,
  });
}

/** Merchant-initiated renewal charge. Needs Monri card tokenization (Monri v1.9 §10). */
async function chargeStoredCard(sub) {
  if (!autoChargeEnabled() || !sub.cardTokenEncrypted) return { status: "not_available" };
  // POST /v2/transaction with the company token, moto, initiation merchant_initiated:
  // wired when the Monri account tokenizes cards (plan 03-subscriptions §2.6 blocker).
  return { status: "not_available" };
}

let templateCache = null;
function reminderHtml({ sub, amount, deadline, automatic }) {
  templateCache ??= fs.readFileSync(path.join(__dirname, "templates/sub_email_payment_failed.html"), "utf8");
  const { resolveLogoSrc } = require("../../fiscalDocuments/shared/logo");
  const payUrl = process.env.ADMIN_PANEL_URL ? `${String(process.env.ADMIN_PANEL_URL).replace(/\/$/, "")}/organizer/subscription` : "";
  let html = templateCache;
  if (!automatic) html = html.replace(/<!--DECLINED_START-->[\s\S]*?<!--DECLINED_END-->/, "");
  if (!payUrl) html = html.replace(/<!--BUTTON_START-->[\s\S]*?<!--BUTTON_END-->/, "");
  const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const tokens = {
    HTML_LANG: "en",
    SUBJECT: "Your Pleis subscription is unpaid",
    TITLE: "Your Pleis subscription is unpaid",
    GREETING: "Hello,",
    DECLINED_LINE: "We could not charge the card stored for your subscription.",
    BODY: `Please pay in the Pleis app by ${deadline}. Otherwise access to the paid modules ends on that day; Pleis Base stays.`,
    LBL_AMOUNT: "Amount due",
    AMOUNT: amount.toFixed(2),
    LBL_DEADLINE: "Pay by",
    DEADLINE: deadline,
    PAY_URL: payUrl,
    BUTTON: "Pay now",
    FOOTER: `Contract ${esc(sub.contractNumber || "")}. Utopia Technologies d.o.o.`,
    LOGO_SRC: resolveLogoSrc({ forEmail: true }),
  };
  return html.replace(/\{\{([A-Z_]+)\}\}/g, (_, k) => esc(tokens[k] ?? ""));
}

async function sendReminder(sub, D) {
  const { User } = require("@UsersModel");
  const holder = await User.findById(sub.contractHolderUserId || sub.companyId).select("email").lean();
  if (!holder?.email) return { skipped: "no_recipient" };
  const due = svc.dueNow(sub, D);
  const deadline = moment(sub.graceUntil).tz(TZ).format("D MMM YYYY");
  const html = reminderHtml({ sub, amount: due.amount, deadline, automatic: sub.renewalMode === "automatic" });
  const { sendEmailViaMailgun } = require("../../../helperUtils/emailUtil");
  const res = await sendEmailViaMailgun(holder.email, "Your Pleis subscription is unpaid", html);
  return { sent: Boolean(res?.success), to: holder.email };
}

async function runSubscriptionBilling({ now = new Date() } = {}) {
  const D = await loadPlatformDefaults();
  const summary = { migrated: 0, rolled: 0, charged: 0, pastDue: 0, reminders: 0, ended: 0, errors: 0 };

  // 0. Every organizer company has its subscription record (the old one is migrated once).
  const { User } = require("@UsersModel");
  const organizers = await User.find({ "accountState.userType": "organizer" }).select("_id").lean();
  const have = new Set((await CompanySubscription.find({}).select("companyId").lean()).map((s) => String(s.companyId)));
  for (const o of organizers) {
    if (have.has(String(o._id))) continue;
    try {
      await svc.loadForCompany(o._id);
      summary.migrated += 1;
    } catch (err) {
      console.error("[subscription-billing] migrate", String(o._id), err.message);
    }
  }

  // 1. Periods that fall due.
  const due = await CompanySubscription.find({ status: "Active", billingState: "current", nextDueAt: { $ne: null, $lte: now } }).limit(200).lean();
  for (const sub of due) {
    try {
      const quote = svc.dueNow(sub, D, now);
      if (!(quote.amount > 0)) {
        await CompanySubscription.updateOne({ _id: sub._id, billingState: "current" }, { $set: renewalSet(sub, quote.plan || svc.planOf(sub), now) });
        summary.rolled += 1;
        continue;
      }
      if (sub.renewalMode === "automatic") {
        const charge = await chargeStoredCard(sub);
        if (charge.status === "approved") {
          summary.charged += 1;
          continue;
        }
      }
      const graceUntil = new Date(new Date(sub.nextDueAt).getTime() + pricing.GRACE_DAYS * 86400000);
      const r = await CompanySubscription.updateOne(
        { _id: sub._id, billingState: "current" },
        { $set: { billingState: "past_due", graceUntil, remindersSent: [] } },
      );
      if (r.modifiedCount) {
        summary.pastDue += 1;
        await log(sub, ["grace"], { billingState: "past_due", graceUntil });
      }
    } catch (err) {
      summary.errors += 1;
      console.error("[subscription-billing] due", String(sub._id), err.message);
    }
  }

  // 2. Reminders, and 3. the end of the grace period.
  const open = await CompanySubscription.find({ status: "Active", billingState: "past_due" }).limit(500).lean();
  for (const sub of open) {
    try {
      if (sub.graceUntil && zagrebDay(now).isAfter(zagrebDay(sub.graceUntil))) {
        const r = await CompanySubscription.updateOne(
          { _id: sub._id, billingState: "past_due" },
          { $set: { status: "Inactive", billingState: "current", graceUntil: null, pendingChange: null, pendingUpgrade: null, remindersSent: [] } },
        );
        if (r.modifiedCount) {
          summary.ended += 1;
          const ended = await CompanySubscription.findById(sub._id).lean();
          await svc.mirrorToUser(ended, D);
          await log(sub, ["status"], { status: "Inactive" }, "Not paid within the grace period");
        }
        continue;
      }
      const day = graceDayOf(sub.nextDueAt, now);
      const dueDays = REMINDER_DAYS.filter((d) => d <= day && !(sub.remindersSent || []).includes(d));
      if (!dueDays.length) continue;
      // Claim first so two workers never send twice; a missed day sends only the latest reminder.
      const r = await CompanySubscription.updateOne(
        { _id: sub._id, remindersSent: { $nin: dueDays } },
        { $addToSet: { remindersSent: { $each: dueDays } } },
      );
      if (!r.modifiedCount) continue;
      const res = await sendReminder(sub, D);
      if (res.sent) summary.reminders += 1;
      else console.error("[subscription-billing] reminder not sent", String(sub._id), res.skipped || "mailgun");
    } catch (err) {
      summary.errors += 1;
      console.error("[subscription-billing] grace", String(sub._id), err.message);
    }
  }
  if (Object.values(summary).some((v) => v > 0)) console.log("[subscription-billing]", JSON.stringify(summary));
  return summary;
}

module.exports = { runSubscriptionBilling, reminderHtml, graceDayOf };
