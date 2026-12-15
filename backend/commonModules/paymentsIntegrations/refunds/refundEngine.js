/**
 * Refund engine (Monri v1.9 §6, §7; Payout v16 §2.4, §2.5; plan 02-refunds §2).
 *
 *   previewRefund   the amounts the dialog shows, from the same calculation
 *   startRefund     reserve the original, write the reverse row and the attempt,
 *                   ask Monri (card part) or approve at once (voucher only)
 *   retryDueRefunds         cron: not-delivered retries; waits on the live switch
 *   resolveUnknownRefunds   cron: ask Monri about refunds with no definite answer
 *
 * One refund at a time per original (refundInFlightId); the guard and the two
 * new documents are written in one Mongo transaction, and a second request
 * with the same idempotency key returns the first attempt.
 */
const mongoose = require("mongoose");
const PaymentLedgerEntry = require("../ledger/PaymentLedgerEntry.model");
const MonriTransaction = require("../monri/MonriTransaction");
const { isLiveRefundEnabled, refundViaMonri } = require("../monri/refundService");
const { verifyTransaction } = require("../monri/monriService");
const { resolveRates } = require("../ledger/rateResolver");
const RefundAttempt = require("./RefundAttempt.model");
const { allocateRefundNumber } = require("./RefundNumberSequence.model");
const { computeRefund, reservationPenaltyRow, reservationPenaltyCents } = require("./refundAmounts");
const { assertEligible, refuse } = require("./refundEligibility");
const { priceItems } = require("./refundItems");

const NOT_DELIVERED_RETRY_MS = 10 * 60 * 1000;
const LIVE_SWITCH_RETRY_MS = 60 * 60 * 1000;
const PURCHASE_OF = {
  ORDERING: "ordering_purchase",
  RESERVATION: "reservation_purchase",
  TICKETING: "ticketing_purchase",
  SUBSCRIPTION: "subscription_payment",
};

const flag = (name) => process.env[name] === "true";

/* ------------------------------------------------------------------ loads */

async function loadOriginal({ originalEntryId, module, orderId }) {
  if (originalEntryId) return PaymentLedgerEntry.findById(originalEntryId).lean();
  if (!module || !orderId) return null;
  return PaymentLedgerEntry.findOne({
    module,
    orderId,
    $or: [{ transactionType: PURCHASE_OF[module] }, { transactionType: null }, { transactionType: { $exists: false } }],
  })
    .sort({ capturedAt: 1 })
    .lean();
}

/** Sums over the original's reverse rows that are not failed, and its approved Monri refunds. */
async function priorOf(original) {
  const rows = await PaymentLedgerEntry.find({
    linkedEntryId: original._id,
    transactionType: /_refund$/,
    status: { $ne: "failed" },
  })
    .select("refund commissionCents processingFeeCents tipAmountCents serviceFeeCents status")
    .lean();
  const approved = await RefundAttempt.find({ originalEntryId: original._id, status: "approved" })
    .select("channel monri.refundId amounts.p1Cents")
    .lean();
  const monri = approved.filter((a) => a.channel === "monri");
  return {
    baseCents: rows.reduce((n, r) => n + (r.refund?.baseCents || 0), 0),
    commissionCents: rows.reduce((n, r) => n - (r.commissionCents || 0), 0),
    // P1 already attributed to earlier refunds, whatever their cause: an organizer-caused
    // row stores no processing (the organizer keeps paying it), but its P1 is used up.
    processingCents: approved.reduce((n, a) => n + Number(a.amounts?.p1Cents || 0), 0),
    tipCents: rows.reduce((n, r) => n - (r.tipAmountCents || 0), 0),
    serviceFeeCents: rows.reduce((n, r) => n - (r.serviceFeeCents || 0), 0),
    voucherReleased: rows.some((r) => (r.refund?.voucherReleasedCents || 0) > 0),
    approvedMonri: monri.length,
    knownRefundIds: monri.map((a) => a.monri?.refundId).filter(Boolean),
  };
}

async function loadReservation(original) {
  if (original.module !== "RESERVATION") return null;
  const { UserReservations } = require("@UserReservationsModel");
  return UserReservations.findById(original.orderId).select("voucher status organizationId").lean();
}

/** Processing rate of P2: the original's snapshot, or today's platform rate (ticketing stores none). */
async function p2RateOf(original) {
  const snap = Number(original.rates?.processing);
  if (snap > 0) return snap;
  const rates = await resolveRates({ module: "RESERVATION", companyId: original.companyOrganizer || null });
  return rates.processing;
}

/** A refund in flight or with an unknown answer blocks the next one; say so before the amounts (they count it as gone). */
function assertNotBusy(original) {
  if (original.refundUnknown) refuse("refund_unknown_pending");
  if (original.refundInFlightId) refuse("refund_in_progress");
}

/* ---------------------------------------------------------------- preview */

/**
 * The amounts of a refund, as the dialog shows them. Eligibility is checked
 * too; a refusal comes back as { refused: { code, details } } so the dialog can
 * explain it instead of failing.
 */
async function previewRefund({ originalEntryId, module, orderId, mode = "full", amountCents, items = [], reasonCode, note, actor, source = "dialog" }) {
  const original = await loadOriginal({ originalEntryId, module, orderId });
  if (!original) refuse("original_not_found", 404);
  // Paid at the venue: never refunded through Monri; "Mark as refunded" records it (offAppRefund.js).
  if (original.paymentChannel === "offapp") refuse("paid_outside_pleis");
  assertNotBusy(original);
  const picked = mode === "items" ? await priceItems(original, items) : null;
  const [prior, reservation, processingRate] = await Promise.all([priorOf(original), loadReservation(original), p2RateOf(original)]);
  const amounts = computeRefund({ original, prior, mode, amountCents: picked ? picked.amountCents : amountCents, reasonCode, processingRate });
  let refused = null;
  try {
    assertEligible({ original, actor, reasonCode, mode, source, note: note ?? "-", priorApprovedMonri: prior.approvedMonri, cardCents: amounts.cardCents, reservation });
  } catch (err) {
    refused = { code: err.code || err.message, details: err.details || {} };
  }
  const warnings = [];
  if (!amounts.closes && amounts.cardCents > 0 && !flag("MONRI_MULTIPLE_REFUNDS_PER_PAYMENT")) {
    warnings.push("partial_refund_is_the_only_monri_refund");
  }
  const penaltyCents =
    reasonCode === "reservation_cancelled_by_organizer"
      ? reservationPenaltyCents({ prepaidCents: original.capturedCents ?? original.amountCents, rates: await penaltyRates(original) })
      : 0;
  return {
    original: {
      id: String(original._id),
      module: original.module,
      orderId: String(original.orderId),
      capturedCents: amounts.refundable.capturedCents,
      refundedCents: amounts.refundable.refundedCents,
      refundableCents: amounts.refundable.totalCents,
      refundableWithoutTipCents: amounts.refundable.withoutTipCents,
      paymentMethod: original.paymentMethod || null,
      cardBrand: original.cardBrand || null,
      cardLast4: original.cardLast4 || null,
      payoutStatus: original.payoutStatus,
      afterPayout: original.payoutStatus === "PAID",
      statementId: original.statementId || null,
    },
    amounts: publicAmounts(amounts, penaltyCents),
    items: picked ? picked.items : [],
    refused,
    warnings,
  };
}

function publicAmounts(a, penaltyCents = 0) {
  return {
    reasonCode: a.reasonCode,
    causedBy: a.cause,
    mode: a.mode,
    closes: a.closes,
    baseCents: a.C,
    tipCents: a.tipCents,
    commissionCents: a.commissionC,
    p1Cents: a.P1,
    p2Cents: a.P2,
    guestGetsCents: a.guestGetsCents,
    cardCents: a.cardCents,
    voucherReleasedCents: a.voucherReleasedCents,
    guestRetainedCents: a.guestRetainedCents,
    refundProcessingFeeCents: a.refundProcessingFeeCents,
    organizerCostCents: a.organizerCostCents + penaltyCents,
    penaltyCents,
  };
}

/** Rates of the cancel penalty: the Company's own floor and cap (else Price Management). */
async function penaltyRates(original, companyId = original.companyOrganizer || null) {
  const rates = await resolveRates({ module: "RESERVATION", companyId });
  return { ...rates, commission: original.rates?.commission || rates.commission };
}

/* ------------------------------------------------------------------ start */

/**
 * Start a refund. Returns the attempt (status approved / pending / retry /
 * unknown / waiting_live_switch / declined).
 *
 * input: { originalEntryId | module + orderId, mode, amountCents, items,
 *          reasonCode, note, actor, idempotencyKey, source }
 */
async function startRefund(input) {
  if (!flag("REFUNDS_V19_ENABLED")) refuse("refunds_v19_disabled", 503);
  const { mode = "full", amountCents, reasonCode, note = "", actor = { role: "system" }, source = "dialog" } = input;
  if (!input.idempotencyKey) refuse("idempotency_key_required", 400);

  const existing = await RefundAttempt.findOne({ idempotencyKey: input.idempotencyKey }).lean();
  if (existing) return existing;

  const original = await loadOriginal(input);
  if (!original) refuse("original_not_found", 404);
  // Paid at the venue: never refunded through Monri; "Mark as refunded" records it (offAppRefund.js).
  if (original.paymentChannel === "offapp") refuse("paid_outside_pleis");
  assertNotBusy(original);
  // Items mode: the server prices the picked lines (an amount sent with them is ignored).
  const picked = mode === "items" ? await priceItems(original, input.items) : null;
  const items = picked ? picked.items : [];
  const [prior, reservation, processingRate] = await Promise.all([priorOf(original), loadReservation(original), p2RateOf(original)]);
  const amounts = computeRefund({ original, prior, mode, amountCents: picked ? picked.amountCents : amountCents, reasonCode, processingRate });
  assertEligible({ original, actor, reasonCode, mode, source, note, priorApprovedMonri: prior.approvedMonri, cardCents: amounts.cardCents, reservation });

  // Chargeback: the bank already returned the money; nothing is sent to Monri.
  const isChargeback = input.channel === "chargeback";
  if (isChargeback && reasonCode !== "chargeback") refuse("chargeback_reason_required", 400);
  const monriOrderNumber = amounts.cardCents > 0 ? String(original.orderId) : null;
  if (monriOrderNumber && !isChargeback) {
    const tx = await MonriTransaction.findOne({ orderNumber: monriOrderNumber }).select("status amount capturedAmount refundedAmount").lean();
    // capturedAmount: what Monri really captured when it differs from the expected amount.
    const captured = Number(tx?.capturedAmount ?? tx?.amount ?? 0);
    const left = captured - Number(tx?.refundedAmount || 0);
    const capturedAtMonri = ["paid", "refunded"].includes(tx?.status) || tx?.capturedAmount != null;
    if (!tx || !capturedAtMonri || amounts.cardCents > left) {
      refuse("monri_payment_not_refundable", 409, { monriAmount: tx?.amount ?? null, refundedAmount: tx?.refundedAmount ?? null });
    }
  }

  const attemptId = new mongoose.Types.ObjectId();
  const reverseId = new mongoose.Types.ObjectId();
  const afterPayout = original.payoutStatus === "PAID";
  const channel = isChargeback ? "chargeback" : amounts.cardCents > 0 ? "monri" : "voucher";

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // The partial-refund lock (§6.1, §6.9): one in flight, Σ C ≤ refundable.
      const cap = amounts.refundable.capturedCents - amounts.refundable.serviceFeeCents;
      const guard = await PaymentLedgerEntry.findOneAndUpdate(
        {
          _id: original._id,
          refundInFlightId: null,
          refundUnknown: { $ne: true },
          $expr: {
            $lte: [{ $add: [{ $ifNull: ["$refundedBaseCents", 0] }, { $ifNull: ["$refundPendingBaseCents", 0] }, amounts.C] }, cap],
          },
        },
        {
          $set: {
            refundInFlightId: attemptId,
            // Disputes are EXCLUDED with reason CHARGEBACK before payout (Payout v16 §2.3).
            ...(isChargeback && !afterPayout
              ? { payoutStatus: "EXCLUDED", exclusionReason: "CHARGEBACK", excludedAt: new Date(), excludedBy: actor.userId || null }
              : {}),
          },
          $inc: { refundPendingBaseCents: amounts.C },
        },
        { session, new: true },
      );
      if (!guard) refuse("refund_in_progress");

      await PaymentLedgerEntry.create(
        [
          {
            _id: reverseId,
            schemaVersion: 17,
            entryKey: `refund:${attemptId}`,
            transactionType: amounts.row.transactionType,
            status: "pending",
            linkedEntryId: original._id,
            orderId: original.orderId,
            orderType: original.orderType,
            module: original.module,
            organization: original.organization,
            companyOrganizer: original.companyOrganizer,
            user: original.user,
            provider: channel === "voucher" ? "voucher" : "monri",
            amountCents: amounts.row.grossCents,
            currency: original.currency || "EUR",
            paymentStatus: "refund_pending",
            paymentMethod: original.paymentMethod,
            cardLast4: original.cardLast4,
            cardBrand: original.cardBrand,
            // The reverse row documents the same parties as the payment it reverses.
            organizerSnapshot: original.organizerSnapshot,
            billingSnapshot: original.billingSnapshot,
            capturedAt: null,
            ...amounts.row,
            rates: { ...(original.rates || {}), processing: processingRate },
            refund: {
              channel,
              reasonCode,
              causedBy: amounts.cause,
              baseCents: amounts.C,
              processingFeeCents: amounts.refundProcessingFeeCents,
              guestRetainedCents: amounts.guestRetainedCents,
              note,
              initiatedBy: actor.userId || null,
              voucherReleasedCents: amounts.voucherReleasedCents,
            },
            // Before payout the pair nets in the same statement; after payout the row is due at once (set on approval).
            // Chargeback: kept out of statements; after payout ops settle it by hand (manual adjustment).
            payoutStatus: isChargeback ? "EXCLUDED" : afterPayout ? "PENDING" : original.payoutStatus,
            payoutEligibleAt: isChargeback ? null : afterPayout ? null : original.payoutEligibleAt,
            ...(isChargeback
              ? {
                  exclusionReason: afterPayout ? "CHARGEBACK_AFTER_PAYOUT" : "CHARGEBACK",
                  excludedAt: new Date(),
                  excludedBy: actor.userId || null,
                }
              : {}),
            paymentChannel: "pleis",
            documentStatus: "PENDING",
          },
        ],
        { session },
      );

      await RefundAttempt.create(
        [
          {
            _id: attemptId,
            idempotencyKey: input.idempotencyKey,
            module: original.module,
            originalEntryId: original._id,
            reverseEntryId: reverseId,
            orderId: original.orderId,
            monriOrderNumber,
            reasonCode,
            causedBy: amounts.cause,
            note,
            mode: amounts.mode,
            items,
            source,
            channel,
            amounts: { ...publicAmounts(amounts), closes: amounts.closes },
            actor: {
              userId: actor.userId || null,
              role: actor.role || "system",
              name: actor.name || "",
              via: actor.via || null,
            },
            status: "pending",
          },
        ],
        { session },
      );
    });
  } catch (err) {
    // Same key sent twice at once: the first one wins.
    if (err?.code === 11000) {
      const first = await RefundAttempt.findOne({ idempotencyKey: input.idempotencyKey }).lean();
      if (first) return first;
    }
    throw err;
  } finally {
    session.endSession();
  }

  if (channel !== "monri") return applyApproved(attemptId, null);
  return sendToMonri(attemptId);
}

/* ------------------------------------------------------------------ Monri */

/** Dev only: MONRI_REFUND_STUB=approved|declined|unknown|not_delivered answers without calling Monri. */
async function callMonri(attempt, knownRefundIds) {
  const stub = process.env.NODE_ENV !== "production" ? process.env.MONRI_REFUND_STUB : "";
  if (stub) {
    if (stub === "approved") {
      return { outcome: "approved", response: { status: "approved", transaction_type: "refund", amount: String(attempt.amounts.cardCents), id: `stub-${attempt._id}` } };
    }
    if (stub === "declined") return { outcome: "declined", response: { status: "declined", response_code: "1005" } };
    const err = new Error(`stub_${stub}`);
    err.code = stub === "not_delivered" ? "MONRI_REFUND_NOT_DELIVERED" : "MONRI_REFUND_UNKNOWN";
    throw err;
  }
  return refundViaMonri({ orderNumber: attempt.monriOrderNumber, amountCents: attempt.amounts.cardCents, knownRefundIds });
}

async function sendToMonri(attemptId) {
  const attempt = await RefundAttempt.findById(attemptId).lean();
  if (!attempt || !["pending", "retry", "waiting_live_switch"].includes(attempt.status)) return attempt;

  if (!isLiveRefundEnabled() && !(process.env.NODE_ENV !== "production" && process.env.MONRI_REFUND_STUB)) {
    return RefundAttempt.findByIdAndUpdate(
      attemptId,
      { $set: { status: "waiting_live_switch", "monri.lastError": "live_refund_disabled", "monri.nextRetryAt": new Date(Date.now() + LIVE_SWITCH_RETRY_MS) } },
      { new: true },
    ).lean();
  }

  // Claim the send so two workers never call Monri for the same attempt.
  const claimed = await RefundAttempt.findOneAndUpdate(
    { _id: attemptId, status: attempt.status, "monri.attempts": attempt.monri?.attempts || 0 },
    { $set: { status: "pending" }, $inc: { "monri.attempts": 1 } },
    { new: true },
  ).lean();
  if (!claimed) return RefundAttempt.findById(attemptId).lean();

  const prior = await priorOf({ _id: attempt.originalEntryId });
  try {
    const result = await callMonri(claimed, prior.knownRefundIds);
    if (result.outcome === "approved") return applyApproved(attemptId, result.response);
    return applyDeclined(attemptId, result.response, result.reason || "monri_refund_declined");
  } catch (err) {
    if (err.code === "MONRI_REFUND_NOT_DELIVERED") {
      // Started from the dialog: give the original back as it was so the refund can be
      // started again. Automatic refunds (event cancel, …) keep retrying on their own.
      if (claimed.source === "dialog") return releaseNotSent(attemptId, err.message);
      return RefundAttempt.findByIdAndUpdate(
        attemptId,
        { $set: { status: "retry", "monri.lastError": err.message, "monri.nextRetryAt": new Date(Date.now() + NOT_DELIVERED_RETRY_MS) } },
        { new: true },
      ).lean();
    }
    // Unknown: never retried blind; the original is blocked until resolved.
    await PaymentLedgerEntry.updateOne({ _id: attempt.originalEntryId }, { $set: { refundUnknown: true } });
    console.error(`[refund] ${attemptId} unknown Monri answer:`, err.message);
    return RefundAttempt.findByIdAndUpdate(
      attemptId,
      { $set: { status: "unknown", "monri.lastError": err.message, "monri.response": err.response || null } },
      { new: true },
    ).lean();
  }
}

/* --------------------------------------------------------------- outcomes */

/**
 * Monri never received the refund: nothing was refunded. The attempt ends as not_sent,
 * its reverse row as failed (no document), and the original's refund lock is released:
 * the original keeps its status and the refund can be started again.
 */
const NEVER_SENT_ERROR = /^monri_refund_no_answer: .*\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)\b/;

async function releaseNotSent(attemptId, message) {
  const attempt = await RefundAttempt.findOneAndUpdate(
    { _id: attemptId, status: { $in: ["pending", "unknown"] } },
    { $set: { status: "not_sent", "monri.lastError": message, "monri.nextRetryAt": null } },
    { new: true },
  ).lean();
  if (!attempt) return RefundAttempt.findById(attemptId).lean();
  await PaymentLedgerEntry.updateOne(
    { _id: attempt.reverseEntryId },
    { $set: { status: "failed", paymentStatus: "refund_not_sent", documentStatus: "NONE" } },
  );
  await PaymentLedgerEntry.updateOne(
    { _id: attempt.originalEntryId, refundInFlightId: attempt._id },
    { $inc: { refundPendingBaseCents: -attempt.amounts.baseCents }, $set: { refundInFlightId: null, refundUnknown: false } },
  );
  console.warn(`[refund] ${attemptId} not sent to Monri (${message}); original ${attempt.originalEntryId} released`);
  return attempt;
}

async function applyApproved(attemptId, response) {
  const session = await mongoose.startSession();
  let attempt = null;
  try {
    await session.withTransaction(async () => {
      attempt = await RefundAttempt.findOne({ _id: attemptId, status: { $in: ["pending", "unknown", "retry"] } }).session(session);
      if (!attempt) return;
      const original = await PaymentLedgerEntry.findById(attempt.originalEntryId).session(session);
      const now = new Date();
      const number = await allocateRefundNumber(session);
      const afterPayout = original.payoutStatus === "PAID";
      const C = attempt.amounts.baseCents;

      await PaymentLedgerEntry.updateOne(
        { _id: attempt.reverseEntryId },
        {
          $set: {
            status: "completed",
            paymentStatus: "refunded",
            capturedAt: now,
            providerTransactionId: response?.id != null ? String(response.id) : null,
            "refund.number": number,
            ...(afterPayout && attempt.channel !== "chargeback" ? { payoutStatus: "PENDING", payoutEligibleAt: now } : {}),
          },
        },
        { session },
      );
      const closes = original.refundedBaseCents + C >= (original.capturedCents ?? original.amountCents) - (original.module === "TICKETING" ? original.serviceFeeCents || 0 : 0);
      await PaymentLedgerEntry.updateOne(
        { _id: original._id },
        {
          $inc: { refundedBaseCents: C, refundPendingBaseCents: -C },
          $set: { refundInFlightId: null, refundUnknown: false, ...(closes ? { status: "refunded" } : {}) },
        },
        { session },
      );
      if (attempt.channel === "monri") {
        await MonriTransaction.updateOne(
          { orderNumber: attempt.monriOrderNumber },
          { $inc: { refundedAmount: attempt.amounts.cardCents } },
          { session },
        );
        // Refunded once everything Monri captured went back (an extra capture can be refunded on its own).
        await MonriTransaction.updateOne(
          {
            orderNumber: attempt.monriOrderNumber,
            $expr: { $gte: ["$refundedAmount", { $ifNull: ["$capturedAmount", "$amount"] }] },
          },
          { $set: { status: "refunded" } },
          { session },
        );
      }
      attempt.status = "approved";
      attempt.approvedAt = now;
      attempt.refundNumber = number;
      attempt.amounts.closes = closes;
      attempt.monri.response = response || null;
      attempt.monri.refundId = response?.id != null ? String(response.id) : null;
      attempt.monri.lastError = null;
      attempt.monri.nextRetryAt = null;
      attempt.markModified("amounts");
      await attempt.save({ session });
    });
  } finally {
    session.endSession();
  }
  const done = await RefundAttempt.findById(attemptId).lean();
  if (done?.status === "approved") {
    const { runSideEffects } = require("./refundSideEffects");
    await runSideEffects(done).catch((err) => console.error(`[refund] side effects ${attemptId}:`, err.message));
  }
  return RefundAttempt.findById(attemptId).lean();
}

async function applyDeclined(attemptId, response, reason) {
  const attempt = await RefundAttempt.findOneAndUpdate(
    { _id: attemptId, status: { $in: ["pending", "unknown", "retry"] } },
    {
      $set: {
        status: "declined",
        declinedAt: new Date(),
        needsExclusion: reason !== "monri_returned_earlier_refund",
        "monri.response": response || null,
        "monri.lastError": reason,
      },
    },
    { new: true },
  ).lean();
  if (!attempt) return RefundAttempt.findById(attemptId).lean();
  // Nothing is ever issued for a declined refund: NONE is its terminal document_status (v17).
  await PaymentLedgerEntry.updateOne({ _id: attempt.reverseEntryId }, { $set: { status: "failed", paymentStatus: "refund_declined", documentStatus: "NONE" } });
  await PaymentLedgerEntry.updateOne(
    { _id: attempt.originalEntryId, refundInFlightId: attempt._id },
    { $inc: { refundPendingBaseCents: -attempt.amounts.baseCents }, $set: { refundInFlightId: null, refundUnknown: false } },
  );
  // Nothing is issued (§6.9). The superadmin excludes the original from payout and settles outside the app.
  console.error(`[refund] declined ${attemptId} (${reason}) on original ${attempt.originalEntryId}`);
  return attempt;
}

/* ------------------------------------------------------------------- cron */

async function retryDueRefunds({ limit = 20 } = {}) {
  if (!flag("REFUNDS_V19_ENABLED")) return { skipped: true };
  const due = await RefundAttempt.find({
    status: { $in: ["retry", "waiting_live_switch"] },
    "monri.nextRetryAt": { $lte: new Date() },
  })
    .select("_id")
    .limit(limit)
    .lean();
  const summary = {};
  for (const a of due) {
    const r = await sendToMonri(a._id).catch((err) => ({ status: `error: ${err.message}` }));
    summary[r?.status] = (summary[r?.status] || 0) + 1;
  }
  if (due.length) console.log("[refund] retry", JSON.stringify(summary));
  return summary;
}

/**
 * Unknown answers (§6.9): ask Monri. The order's latest transaction is our
 * refund (type refund, same amount, an id not recorded before) → approved; still
 * the purchase → no refund was made → declined, the original is released.
 */
async function resolveUnknownRefunds({ limit = 20 } = {}) {
  if (!flag("REFUNDS_V19_ENABLED")) return { skipped: true };
  const unknown = await RefundAttempt.find({ status: "unknown" }).limit(limit).lean();
  const summary = { approved: 0, declined: 0, open: 0 };
  for (const a of unknown) {
    try {
      // Recorded as unknown before not-sent errors were told apart: the error proves
      // the request never reached Monri, so the original is simply released.
      if (NEVER_SENT_ERROR.test(a.monri?.lastError || "")) {
        await releaseNotSent(a._id, a.monri.lastError);
        summary.notSent = (summary.notSent || 0) + 1;
        continue;
      }
      const remote = await verifyTransaction(a.monriOrderNumber);
      const prior = await priorOf({ _id: a.originalEntryId });
      const isRefund = String(remote?.transaction_type || "").toLowerCase() === "refund";
      if (isRefund && Number(remote.amount) === Number(a.amounts.cardCents) && !prior.knownRefundIds.includes(String(remote.id))) {
        await applyApproved(a._id, remote);
        summary.approved += 1;
      } else if (remote && !isRefund) {
        await applyDeclined(a._id, remote, "monri_no_refund_found");
        summary.declined += 1;
      } else summary.open += 1;
    } catch (err) {
      summary.open += 1;
      console.error(`[refund] resolve ${a._id}:`, err.message);
    }
  }
  if (unknown.length) console.log("[refund] resolve unknown", JSON.stringify(summary));
  return summary;
}

/* ----------------------------------------------------------------- penalty */

/**
 * reservation_cancel_penalty (Requirement Set v13.13 §P; Payout v16 §2.5):
 * written when the organizer cancels a confirmed reservation, paid or free,
 * inside the free allowance too. PENDING, eligible at once. Once per reservation.
 */
async function recordReservationCancelPenalty({ reservation, prepaidEntry, actor = {} }) {
  const rates = await penaltyRates(prepaidEntry || {}, prepaidEntry?.companyOrganizer || reservation.companyOrganizer || null);
  const prepaid = prepaidEntry ? prepaidEntry.capturedCents ?? prepaidEntry.amountCents : 0;
  const row = reservationPenaltyRow({ prepaidCents: prepaid, rates });
  // No commission configured for reservations (rate 0, floor 0): no penalty row.
  if (!(row.commissionCents > 0)) return null;
  const now = new Date();
  const { ObjectId } = mongoose.Types;
  return PaymentLedgerEntry.findOneAndUpdate(
    { entryKey: `res_penalty:${reservation._id}` },
    {
      $setOnInsert: {
        schemaVersion: 17,
        entryKey: `res_penalty:${reservation._id}`,
        linkedEntryId: prepaidEntry?._id || null,
        orderId: new ObjectId(String(reservation._id)),
        orderType: "userreservations",
        module: "RESERVATION",
        organization: reservation.organizationId,
        companyOrganizer: prepaidEntry?.companyOrganizer || reservation.companyOrganizer || null,
        user: reservation.userId || null,
        provider: "pleis",
        amountCents: 0,
        paymentStatus: "not_applicable",
        capturedAt: now,
        ...row,
        status: "completed",
        rates: { ...rates },
        notes: `Organizer cancelled a confirmed reservation${actor.name ? ` (${actor.name})` : ""}`,
        payoutStatus: "PENDING",
        payoutEligibleAt: now,
        paymentChannel: "pleis",
        documentStatus: "NONE",
      },
    },
    { upsert: true, new: true },
  ).lean();
}

module.exports = {
  loadOriginal,
  priorOf,
  previewRefund,
  startRefund,
  sendToMonri,
  applyApproved,
  applyDeclined,
  retryDueRefunds,
  resolveUnknownRefunds,
  releaseNotSent,
  recordReservationCancelPenalty,
};
