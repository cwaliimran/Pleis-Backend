const cron = require("node-cron");
const { acquireLock, releaseLock } = require("@redisCache");

const {
  reconcilePendingMonriPayments,
} = require("../../commonModules/paymentsIntegrations/monri/monriReconcileService");
const {
  runDocumentReconciliation,
} = require("../../commonModules/paymentsIntegrations/ledger/documentReconciliationService");
const {
  sweepFiscalDocuments,
} = require("../../commonModules/fiscalDocuments/jobs/documentSweeper");
const {
  expireUnpaidPayNowOrders,
} = require("../../commonModules/menuItemsAndOrders/unpaidOrderExpiryService");
const {
  retryDueMenuOrderRefunds,
} = require("../../commonModules/menuItemsAndOrders/orderRefundService");

const { runRecurringEventsCron } = require("./events/recurringEvents.core");
const { runEventReminderCron } = require("./events/eventReminder.cron");
const {
  runRecurringPromotionsCron,
} = require("../../admin/loyalty/promotions/utils/recurringPromotion.core");
const {
  runRecurringGlobalPromotionsCron,
} = require("../../admin/globalLoyalty/promotions/utils/recurringPromotion.core");
const {
  runLoyaltyChallengeExpiringSoonCron,
} = require("./loyalty/challenges/challengeExpiringSoonCron");
const {
  runGlobalChallengeExpiringSoonCron,
} = require("./globalLoyalty/challenges/globalChallengeExpiringSoonCron");
const { flushEngagementBuffer } = require("./engagement/flushEngagementBuffer");
const {
  PromoCodeExpireCron,
} = require("./promoCodeValidity/PromoCodeExpire.cron");
const {
  giveAwaysExpireCron,
  giveAwaysExpireAndWinnerCron,
} = require("./giveAways/giveAwaysExpireAndWinnerCron.cron");
const { runLoyaltyChallengeUpdateCron } = require("./loyalty/challenges/challengeUpdate");
const globalStatusDemotionCron = require("./statusDemotion/globalStatusDemotion/globalStatusDemotion.cron");
const loyaltyStatusDemotionCron = require("./statusDemotion/loyaltyStatusDemotion/loyaltyStatusDemotion.crom");
const {
  runTopSpenderMonthlyCron,
} = require("../../services/globalStreaksAndBadgesService/triggerGlobalStreak");
const { runLogCleanupCron } = require("./logging/logCleanup.cron");

const startCrons = () => {
  /* ======================================================
     🔁 CRON 1: Monri reconcile (every 10 minutes)
     If the user never hits success URL / webhook, ask Monri
     whether the charge was captured and fulfill if approved.
     Redis lock: only one server runs the scan.
     ====================================================== */
  cron.schedule("*/10 * * * *", async () => {
    const lockKey = "cron:reconcile-monri-payments";
    const lock = await acquireLock(lockKey, 300);

    if (!lock) {
      console.warn("[payment-reconcile] skipped — another instance holds the lock");
      return;
    }

    const maxTries = 2;
    try {
      for (let attempt = 1; attempt <= maxTries; attempt++) {
        console.log(`[payment-reconcile] starting try ${attempt}/${maxTries}`);
        try {
          const summary = await reconcilePendingMonriPayments();
          const monriFailed = (summary.timeouts || 0) + (summary.errors || 0);
          console.log(
            "[payment-reconcile] try result",
            JSON.stringify({ attempt, maxTries, ...summary }),
          );
          if (monriFailed >= 2 && attempt < maxTries) {
            console.warn(
              "[payment-reconcile] Monri bad response — restarting job now",
            );
            continue;
          }
          return;
        } catch (err) {
          console.error(
            `[payment-reconcile] job crashed try ${attempt}/${maxTries}:`,
            err.message,
          );
          if (attempt >= maxTries) return;
          console.warn("[payment-reconcile] restarting job now");
        }
      }
    } finally {
      await releaseLock(lockKey, lock);
    }
  });

  /* ======================================================
     ⏱️ Unpaid pay-now orders (every 5 minutes)
     Expires auto-accept + Pay now menu orders the guest never
     paid once lockUntil has passed, and gives back the voucher
     they drew. A started Monri attempt is checked first.
     Redis lock: one server per run.
     ====================================================== */
  cron.schedule("2-59/5 * * * *", async () => {
    const lockKey = "cron:expire-unpaid-paynow-orders";
    const lock = await acquireLock(lockKey, 240);
    if (!lock) return;
    try {
      await expireUnpaidPayNowOrders();
    } catch (err) {
      console.error("[order-expiry] run failed:", err.message);
    }
    // Orders still unpaid at the venue's closing time of their day are closed.
    try {
      const { closeUnpaidOrdersAfterClosing } = require("../../commonModules/menuItemsAndOrders/unpaidOrderClosingService");
      await closeUnpaidOrdersAfterClosing();
    } catch (err) {
      console.error("[order-closing] run failed:", err.message);
    }
    // Refunds Monri declined (retried once after 24 h) or that waited for
    // MONRI_LIVE_REFUND_ENABLED. Unknown Monri answers are left to operations.
    try {
      await retryDueMenuOrderRefunds();
    } catch (err) {
      console.error("[order-refund] retry run failed:", err.message);
    }
    // Refund engine v1.9 (REFUNDS_V19_ENABLED; no-op while off): not-delivered
    // retries and the live-switch wait, then refunds with an unknown Monri answer.
    try {
      const { retryDueRefunds, resolveUnknownRefunds } = require("../../commonModules/paymentsIntegrations/refunds/refundEngine");
      await retryDueRefunds();
      await resolveUnknownRefunds();
      // Cancelled events whose ticket refunds are not all started (EVENT_CANCEL_REFUNDS_ENABLED).
      const { resumeEventCancelRefunds } = require("../../commonModules/paymentsIntegrations/refunds/eventCancel");
      await resumeEventCancelRefunds();
    } catch (err) {
      console.error("[refund] cron run failed:", err.message);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });

  /* ======================================================
     📄 Document sweeper (every 15 minutes)
     Retries failed confirmation / invoice jobs and queues the
     ones missing for captured payments, so no document stays
     stuck after an outage. Redis lock: one server per run.
     ====================================================== */
  cron.schedule("7,22,37,52 * * * *", async () => {
    const lockKey = "cron:document-sweeper";
    const lock = await acquireLock(lockKey, 600);
    if (!lock) return;
    try {
      await sweepFiscalDocuments();
    } catch (err) {
      console.error("[document-sweeper] run failed:", err.message);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });

  /* ======================================================
     🕛 CRON 2: Recurring events (every day at midnight)
     ====================================================== */
  // cron.schedule("*/5 * * * * *", async () => { //5 seconds for testing
  cron.schedule("0 0 0 * * *", async () => {
    const lockKey = "cron:recurring-events-midnight";
    const lock = await acquireLock(lockKey, 60); // 1 min TTL

    if (!lock) return;

    try {
      await runRecurringEventsCron();
      await runRecurringPromotionsCron();
      await runRecurringGlobalPromotionsCron();
      console.log("✅ Midnight recurring cron completed");
    } catch (err) {
      console.error("❌ Midnight recurring cron failed:", err);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });

  ///* ======================================================
  //   🕛 CRON 3: Event reminders (every minute)
  //   ====================================================== */
  // cron.schedule("*/5 * * * * *", async () => { //5 seconds for testing
  cron.schedule("* * * * *", async () => {
    const lockKey = "cron:event-reminders";
    const lock = await acquireLock(lockKey, 50);

    if (!lock) return;

    try {
      await runEventReminderCron();
    } catch (err) {
      console.error("Reminder cron error:", err);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });

  /* ======================================================
     ⏳ CRON 4: Challenge expiring soon reminders (every hour)
     ====================================================== */
  cron.schedule("0 * * * *", async () => {
    const lockKey = "cron:challenge-expiring-soon";
    const lock = await acquireLock(lockKey, 50);

    if (!lock) return;

    try {
      await runLoyaltyChallengeExpiringSoonCron();
    } catch (err) {
      console.error("Challenge expiring soon cron error:", err);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });
  /* ======================================================
     ⏳ CRON 4: Challenge update 
     ====================================================== */
  cron.schedule("5 0 * * *", async () => {
    const lockKey = "cron:challenge-update";
    const lock = await acquireLock(lockKey, 50);

    if (!lock) return;

    try {
      await runLoyaltyChallengeUpdateCron();
    } catch (err) {
      console.error("Challenge update cron error:", err);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });

  /* ======================================================
     Company subscriptions (Subscription spec v3.5 §8): due periods, grace,
     reminders on days 1, 5 and 9, end of grace. Daily 06:05 Europe/Zagreb.
     ====================================================== */
  cron.schedule(
    "5 6 * * *",
    async () => {
      const lockKey = "cron:subscription-billing";
      const lock = await acquireLock(lockKey, 600);
      if (!lock) return;
      try {
        const { runSubscriptionBilling } = require("../../commonModules/subscriptions/company/subscriptionBillingJob");
        await runSubscriptionBilling();
      } catch (err) {
        console.error("[subscription-billing] run failed:", err.message);
      } finally {
        await releaseLock(lockKey, lock);
      }
    },
    { timezone: "Europe/Zagreb" },
  );

  /* ======================================================
     ⏳ CRON 5: Global Challenge expiring soon reminders (every hour)
     ====================================================== */
  cron.schedule("0 * * * *", async () => {
    const lockKey = "cron:global-challenge-expiring-soon";
    const lock = await acquireLock(lockKey, 50);

    if (!lock) return;

    try {
      await runGlobalChallengeExpiringSoonCron();
    } catch (err) {
      console.error("Global Challenge expiring soon cron error:", err);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });

  // cron.schedule("*/5 * * * * *", async () => { //5 seconds for testing
  cron.schedule("*/10 * * * *", async () => {
    const lockKey = "cron:engagement-buffer-flush";
    const lock = await acquireLock(lockKey, 120);

    if (!lock) return;

    try {
      await flushEngagementBuffer();
      console.log("📊 Engagement buffer flushed");
    } catch (err) {
      console.error("❌ Engagement flush cron failed:", err);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });

  ///* ======================================================
  //   🕛 CRON 6: Promo code expiry (every minute)
  //   ====================================================== */
  // cron.schedule("*/5 * * * * *", async () => { //5 seconds for testing
  cron.schedule("0 * * * *", async () => {
    // run every 1 hour for production
    const lockKey = "cron:promo-code-expiry";
    const lock = await acquireLock(lockKey, 50);

    if (!lock) return;

    try {
      await PromoCodeExpireCron();
    } catch (err) {
      console.error("Promo code expiry cron error:", err);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });

  ///* ======================================================
  //   🕛 CRON 7: Subscription reminder
  //   ====================================================== */
  // cron.schedule("*/3 * * * * *", async () => {
    //5 seconds for testing
  // Retired: the old activeSubscription swap and reminders. Company subscriptions
  // (Subscription spec v3.5) are renewed, put in grace and ended by the daily
  // subscription-billing cron (commonModules/subscriptions/company/subscriptionBillingJob.js).

  ///* ======================================================
  //   🕛 CRON 8: Giveaways expiry (every minute)
  //   ====================================================== */
  // cron.schedule("*/5 * * * * *", async () => { //5 seconds for testing
  cron.schedule("0 * * * *", async () => {
    // run every 1 hour for production
    const lockKey = "cron:giveaways-expiry";
    const lock = await acquireLock(lockKey, 50);

    if (!lock) return;

    try {
      await giveAwaysExpireAndWinnerCron();
    } catch (err) {
      console.error("Giveaways expiry cron error:", err);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });





    ///* ======================================================
  //   🕛 CRON 8: Global status demotion (every minute)
  //   ====================================================== */
  // cron.schedule("*/5 * * * * *", async () => { //5 seconds for testing
  cron.schedule( "0 0 1 1 *", async () => {// At 00:00 on 1 January, once a year
    // run every 1 hour for production
    const lockKey = "cron:global-status-demotion";
    const lock = await acquireLock(lockKey, 50);

    if (!lock) return;

    try {
      await globalStatusDemotionCron();
    } catch (err) {
      console.error("Global status demotion cron error:", err);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });
      ///* ======================================================
  //   🕛 CRON 8: Loyalty status demotion (every minute)
  //   ====================================================== */
  // cron.schedule("*/5 * * * * *", async () => { //5 seconds for testing
  cron.schedule( "0 0 1 1 *", async () => {// At 00:00 on 1 January, once a year
    // run every 1 hour for production
    const lockKey = "cron:loyalty-status-demotion";
    const lock = await acquireLock(lockKey, 50);

    if (!lock) return;

    try {
      await loyaltyStatusDemotionCron();
    } catch (err) {
      console.error("Loyalty status demotion cron error:", err);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });

  /* ======================================================
     🏆 CRON: Top spender badges (1st of every month at 00:00)
     Moved from triggerGlobalStreak.js side-effect registration.
     Orphan crons (reservation reminders / reservation+ticketing
     reconcile) stay intentionally unregistered.
     ====================================================== */
  cron.schedule("0 0 1 * *", async () => {
    const lockKey = "cron:top-spender-monthly";
    const lock = await acquireLock(lockKey, 300);

    if (!lock) return;

    try {
      await runTopSpenderMonthlyCron();
    } catch (err) {
      console.error("Top spender monthly cron error:", err);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });

  /* ======================================================
     🧹 CRON: Log cleanup / rotation (daily at 03:00)
     Rotates continuous app/error/pm2 logs, deletes files
     older than 14 days (access dated files included).
     ====================================================== */
  cron.schedule("0 3 * * *", async () => {
    const lockKey = "cron:log-cleanup";
    const lock = await acquireLock(lockKey, 120);

    if (!lock) return;

    try {
      await runLogCleanupCron();
    } catch (err) {
      console.error("Log cleanup cron error:", err);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });

  /* ======================================================
     🪑 Reservations (every 15 minutes) — Payout v16 §2.2
     Automatic check-in 48 h after the slot ends (writes the
     reservation commission row) and HELD → PENDING for
     prepayments whose free cancellation window has closed.
     ====================================================== */
  cron.schedule("7-59/15 * * * *", async () => {
    const lockKey = "cron:reservation-settlement";
    const lock = await acquireLock(lockKey, 600);
    if (!lock) return;
    try {
      const { runReservationSettlementJobs } = require("../../commonModules/reservations/reservationAutoCheckIn");
      const summary = await runReservationSettlementJobs();
      if (summary.checkedIn || summary.released || summary.failed) {
        console.log("[reservation-settlement]", JSON.stringify(summary));
      }
    } catch (err) {
      console.error("[reservation-settlement] run failed:", err.message);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });

  /* ======================================================
     🧾 CRON: Document reconciliation (daily at 03:30)
     #25 / Billko v2.9 §13.3 — reports any document for a
     payment that never reached a captured state, and any
     captured Pleis payment without a document. Report only.
     ====================================================== */
  cron.schedule("30 3 * * *", async () => {
    const lockKey = "cron:document-reconciliation";
    const lock = await acquireLock(lockKey, 600);

    if (!lock) return;

    try {
      await runDocumentReconciliation({ trigger: "cron" });
    } catch (err) {
      console.error("Document reconciliation cron error:", err);
    } finally {
      await releaseLock(lockKey, lock);
    }
  });

};






module.exports = { startCrons };
