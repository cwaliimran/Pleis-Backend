/**
 * Organizer cancels an event (Monri v1.9 §6.2, §6.10; plan 02-refunds §2.4).
 *
 *   preview   how many ticket purchases are refunded, the total, the processing
 *             fee of the refunds the organizer pays; the service fee is never refunded
 *   cancel    event → cancelled, then a job refunds the ticket price of every paid
 *             purchase with event_cancelled (cause organizer), one refund per purchase
 *             (idempotency key auto:TICKETING:<orderId>:event_cancelled). Free and
 *             unpaid tickets are cancelled at once.
 *
 * The job runs on the event-cancel-refunds queue; the 5-minute refund cron resumes
 * any cancelled event whose refunds are not all started (Redis down, worker restart).
 * Behind EVENT_CANCEL_REFUNDS_ENABLED until phase 5 issues the ticket storno.
 */
const mongoose = require("mongoose");
const PaymentLedgerEntry = require("../ledger/PaymentLedgerEntry.model");
const RefundAttempt = require("./RefundAttempt.model");
const { loadOriginal, priorOf, startRefund } = require("./refundEngine");
const { computeRefund } = require("./refundAmounts");
const { refuse } = require("./refundEligibility");
const { resolveRates } = require("../ledger/rateResolver");

const REASON = "event_cancelled";
const enabled = () => process.env.EVENT_CANCEL_REFUNDS_ENABLED === "true" && process.env.REFUNDS_V19_ENABLED === "true";
const keyOf = (orderId) => `auto:TICKETING:${orderId}:${REASON}`;

function models() {
  if (!mongoose.models.Event) require("../../events/Event");
  const { TicketingOrders } = require("@TicketingOrdersModel");
  const { TicketingBookings } = require("../../bookings/ticketings/TicketingBookings");
  return { Event: mongoose.models.Event, TicketingOrders, TicketingBookings };
}

async function loadEvent(eventId) {
  if (!mongoose.isValidObjectId(eventId)) return null;
  const { Event } = models();
  return Event.findById(eventId).select("basicInfo.title basicInfo.organization companyOrganizer status schedule cancellation").lean();
}

/** Paid ticket purchases of the event and the original ledger row of each. */
async function paidPurchases(eventId) {
  const { TicketingOrders } = models();
  const orders = await TicketingOrders.find({
    event: eventId,
    "paymentDetails.paymentStatus": { $in: ["paid", "refunded"] },
  })
    .select("_id paymentDetails.paymentStatus")
    .lean();
  const out = [];
  for (const o of orders) {
    const original = await loadOriginal({ module: "TICKETING", orderId: o._id });
    out.push({ orderId: o._id, paymentStatus: o.paymentDetails?.paymentStatus, original });
  }
  return out;
}

/** One purchase: what the event refund would be, or why it is skipped. */
async function planPurchase(p, processingRate) {
  const { original } = p;
  if (!original) return { orderId: p.orderId, skip: "no_ledger_row" };
  if (original.paymentChannel === "offapp") return { orderId: p.orderId, skip: "paid_outside_pleis" };
  const done = await RefundAttempt.findOne({ idempotencyKey: keyOf(p.orderId) }).select("status refundNumber").lean();
  if (done) return { orderId: p.orderId, originalEntryId: original._id, started: done.status, number: done.refundNumber || null };
  try {
    const prior = await priorOf(original);
    const a = computeRefund({ original, prior, mode: "full", reasonCode: REASON, processingRate });
    const blocked =
      original.statementId && original.payoutStatus !== "PAID"
        ? "refund_blocked_by_statement"
        : original.refundUnknown
          ? "refund_unknown_pending"
          : original.refundInFlightId
            ? "refund_in_progress"
            : null;
    return {
      orderId: p.orderId,
      originalEntryId: original._id,
      guestGetsCents: a.guestGetsCents,
      p2Cents: a.P2,
      serviceFeeCents: a.refundable.serviceFeeCents,
      blocked,
    };
  } catch (err) {
    return { orderId: p.orderId, originalEntryId: original._id, skip: err.code || err.message };
  }
}

/** Ticketing carries no processing rate of its own; P2 uses today's processing rate. */
async function ticketProcessingRate() {
  return (await resolveRates({ module: "RESERVATION" })).processing;
}

function inScope(event, actor) {
  if (actor.role === "superadmin") return true;
  return (actor.organizations || []).map(String).includes(String(event.basicInfo?.organization));
}

/**
 * { purchases, totalCents, processingFeeCents, serviceFeeKeptCents, blocked: [...], alreadyRefunded, freeTickets }
 */
async function eventCancelPreview({ eventId, actor }) {
  const event = await loadEvent(eventId);
  if (!event || event.status === "deleted" || !inScope(event, actor)) refuse("event_not_found", 404);
  const rate = await ticketProcessingRate();
  const plans = await Promise.all((await paidPurchases(event._id)).map((p) => planPurchase(p, rate)));
  const refundable = plans.filter((p) => p.guestGetsCents != null && !p.blocked);
  const { TicketingOrders, TicketingBookings } = models();
  const freeOrders = await TicketingOrders.find({ event: event._id, "paymentDetails.paymentStatus": { $nin: ["paid", "refunded"] } })
    .select("_id")
    .lean();
  const freeTickets = freeOrders.length
    ? await TicketingBookings.countDocuments({ order: { $in: freeOrders.map((o) => o._id) }, status: { $in: ["pending", "valid"] } })
    : 0;
  return {
    enabled: enabled(),
    event: {
      id: String(event._id),
      title: event.basicInfo?.title || "",
      status: event.status,
      startsAt: event.schedule?.startDateTime || null,
      cancellation: event.cancellation || null,
    },
    purchases: refundable.length,
    totalCents: refundable.reduce((n, p) => n + p.guestGetsCents, 0),
    processingFeeCents: refundable.reduce((n, p) => n + p.p2Cents, 0),
    serviceFeeKeptCents: refundable.reduce((n, p) => n + p.serviceFeeCents, 0),
    blocked: plans.filter((p) => p.blocked).map((p) => ({ orderId: String(p.orderId), code: p.blocked })),
    started: plans.filter((p) => p.started).length,
    skipped: plans.filter((p) => p.skip && p.skip !== "nothing_left_to_refund").map((p) => ({ orderId: String(p.orderId), code: p.skip })),
    alreadyRefunded: plans.filter((p) => p.skip === "nothing_left_to_refund").length,
    freeTickets,
  };
}

/** Cancel the event and queue its refunds. Idempotent: a second call only re-queues. */
async function cancelEvent({ eventId, actor, reason = "" }) {
  if (!enabled()) refuse("event_cancel_refunds_disabled", 409);
  const event = await loadEvent(eventId);
  if (!event || event.status === "deleted" || !inScope(event, actor)) refuse("event_not_found", 404);
  const { Event } = models();
  if (event.status !== "cancelled") {
    if (!["active", "inactive"].includes(event.status)) refuse("event_not_cancellable", 409, { status: event.status });
    const now = new Date();
    const updated = await Event.findOneAndUpdate(
      { _id: event._id, status: event.status },
      {
        $set: {
          status: "cancelled",
          cancellation: {
            cancelledAt: now,
            cancelledBy: actor.userId || null,
            byRole: actor.role || null,
            byName: actor.name || "",
            reason: String(reason || "").slice(0, 500),
            refundsDoneAt: null,
            summary: null,
          },
        },
      },
      { new: true },
    ).lean();
    if (!updated) refuse("event_changed_meanwhile", 409);
  }
  await queueEventRefunds(event._id, actor);
  return eventCancelPreview({ eventId, actor });
}

async function queueEventRefunds(eventId, actor = {}) {
  const payload = {
    eventId: String(eventId),
    actor: { userId: actor.userId ? String(actor.userId) : null, role: actor.role || "system", name: actor.name || "", via: actor.via || null },
  };
  // Start the refunds here at once, so they never depend on a worker being up
  // (Q&A-4 #9). The queued job and the 5-minute cron are the retry path; every
  // purchase has its own idempotency key, so a second pass starts nothing twice.
  setImmediate(() => refundEventPurchases(payload).catch((e) => console.error("[event-cancel] inline", e.message)));
  try {
    const { enqueueEventCancelRefunds } = require("../../../bullmq/queues");
    await enqueueEventCancelRefunds(payload);
  } catch (err) {
    console.error("[event-cancel] queue unavailable, the cron retries what is left:", err.message);
  }
}

/**
 * The job: one event_cancelled refund per paid purchase, free tickets cancelled.
 * Safe to run again: each purchase has its own idempotency key.
 */
async function refundEventPurchases({ eventId, actor = {} }) {
  const event = await loadEvent(eventId);
  // Not in this database: fail loudly rather than finish a job that refunded nothing.
  if (!event) throw Object.assign(new Error(`event_not_found:${eventId}`), { code: "event_not_found" });
  if (event.status !== "cancelled") return { skipped: "event_not_cancelled" };
  const { Event, TicketingOrders, TicketingBookings } = models();
  const refundActor = {
    userId: actor.userId || null,
    role: actor.role === "superadmin" ? "superadmin" : "organizer",
    name: actor.name || "",
    via: actor.via || "system",
    organizations: [String(event.basicInfo?.organization)],
  };

  const summary = { started: 0, approved: 0, pending: 0, declined: 0, blocked: 0, failed: 0, alreadyRefunded: 0, freeTicketsCancelled: 0 };
  const failures = [];
  for (const p of await paidPurchases(event._id)) {
    if (p.original?.paymentChannel === "offapp") continue;
    if (!p.original && p.paymentStatus === "paid") {
      // Paid before its ledger row existed: write the row now (idempotent), then refund it.
      try {
        const { recordPaidCaptureLedger } = require("../ledger/ledgerWriter");
        await recordPaidCaptureLedger({ orderId: p.orderId, orderType: "ticketingbookings", module: "TICKETING", paymentStatus: "paid", notes: "written at event cancel" });
        p.original = await loadOriginal({ module: "TICKETING", orderId: p.orderId });
      } catch (err) {
        console.error(`[event-cancel] ledger row ${p.orderId}:`, err.message);
      }
    }
    if (!p.original) {
      // A paid purchase without its ledger row cannot be refunded: never skip it silently.
      summary.blocked += 1;
      failures.push({ orderId: String(p.orderId), code: "no_ledger_row" });
      continue;
    }
    try {
      const attempt = await startRefund({
        originalEntryId: p.original._id,
        mode: "full",
        reasonCode: REASON,
        actor: refundActor,
        source: "event_cancel",
        idempotencyKey: keyOf(p.orderId),
      });
      summary.started += 1;
      if (attempt.status === "approved") summary.approved += 1;
      else if (attempt.status === "declined") summary.declined += 1;
      else summary.pending += 1;
    } catch (err) {
      const code = err.code || err.message;
      if (code === "nothing_left_to_refund" || code === "already_refunded") summary.alreadyRefunded += 1;
      else if (["refund_blocked_by_statement", "refund_in_progress", "refund_unknown_pending"].includes(code)) {
        summary.blocked += 1;
        failures.push({ orderId: String(p.orderId), code });
      } else {
        summary.failed += 1;
        failures.push({ orderId: String(p.orderId), code });
      }
    }
  }

  // Free (and never paid) tickets: no money moves, the tickets stop scanning.
  const unpaid = await TicketingOrders.find({ event: event._id, "paymentDetails.paymentStatus": { $nin: ["paid", "refunded"] } })
    .select("_id")
    .lean();
  if (unpaid.length) {
    const res = await TicketingBookings.updateMany(
      { order: { $in: unpaid.map((o) => o._id) }, status: { $in: ["pending", "valid"] } },
      { $set: { status: "cancelled" } },
    );
    summary.freeTicketsCancelled = res.modifiedCount;
  }

  const done = summary.failed === 0 && summary.blocked === 0;
  await Event.updateOne(
    { _id: event._id },
    { $set: { "cancellation.summary": { ...summary, failures, at: new Date() }, "cancellation.refundsDoneAt": done ? new Date() : null } },
  );
  // A failed purchase makes the job retry (BullMQ backoff); blocked ones wait for a person / the cron.
  if (summary.failed > 0) {
    const err = new Error(`event_cancel_refunds_failed:${summary.failed}`);
    err.summary = summary;
    throw err;
  }
  return summary;
}

/** Cron: cancelled events whose refunds are not all started yet. */
async function resumeEventCancelRefunds({ limit = 10 } = {}) {
  if (!enabled()) return { resumed: 0 };
  const { Event } = models();
  const events = await Event.find({ status: "cancelled", "cancellation.cancelledAt": { $ne: null }, "cancellation.refundsDoneAt": null })
    .select("_id cancellation")
    .limit(limit)
    .lean();
  let resumed = 0;
  for (const e of events) {
    try {
      await refundEventPurchases({
        eventId: e._id,
        actor: { userId: e.cancellation?.cancelledBy || null, role: e.cancellation?.byRole || "organizer", name: e.cancellation?.byName || "" },
      });
      resumed += 1;
    } catch (err) {
      console.error("[event-cancel] resume", String(e._id), err.message);
    }
  }
  return { resumed };
}

module.exports = { eventCancelPreview, cancelEvent, refundEventPurchases, resumeEventCancelRefunds, queueEventRefunds };
