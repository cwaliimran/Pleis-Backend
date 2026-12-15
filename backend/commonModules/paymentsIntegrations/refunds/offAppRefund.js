/**
 * Refunds outside the app: "Mark as refunded" on an off-app row.
 *
 * An order paid at the venue (cash, the venue's card terminal, other) never
 * passed through Monri, so Pleis cannot refund it. When the organizer gives the
 * guest the money back at the venue, the row is marked refunded here (decided
 * 2026-12-15): whole amount only, by the organizer, a manager or the superadmin.
 *
 *   - No Monri call and no Pleis document (the venue issues its own storno).
 *   - The commission comes back: a completed reverse row (ordering_refund,
 *     off-app channel) with −commission. Before the off-app batch billed the
 *     original, the pair is left out of the batch (nothing is billed); after it,
 *     the reverse row goes into the next batch as a credit.
 *   - The order becomes refunded, and everything loyalty gave for it comes back
 *     (points, menu item bonuses, challenge progress and rewards, the tier it
 *     reached): the same side effects as an in-app refund (refundSideEffects.js).
 *   - The guest gets the usual "order refunded" push; no refund email (Pleis
 *     moved no money).
 */
const mongoose = require("mongoose");
const RefundAttempt = require("./RefundAttempt.model");
const PaymentLedgerEntry = require("../ledger/PaymentLedgerEntry.model");
const { allocateRefundNumber } = require("./RefundNumberSequence.model");
const { refuse } = require("./refundEligibility");

const REASON = "refunded_at_venue";
const int = (v) => Math.round(Number(v) || 0);

function assertAllowed({ original, actor }) {
  if (!original) refuse("original_not_found", 404);
  if (original.paymentChannel !== "offapp") refuse("not_an_off_app_payment");
  if (original.module !== "ORDERING" || !/_purchase$/.test(original.transactionType || "")) refuse("not_a_purchase");
  if (original.status === "refunded" || int(original.refundedBaseCents) > 0) refuse("already_refunded");
  if (original.status !== "completed") refuse("not_refundable_status", 409, { status: original.status });
  if (original.refundInFlightId) refuse("refund_in_progress");
  const role = actor?.role || "system";
  if (!["superadmin", "organizer", "manager"].includes(role)) refuse("refund_not_allowed_for_role", 403);
  if (role !== "superadmin") {
    const own = (actor.organizations || []).map(String);
    if (!own.includes(String(original.organization))) refuse("not_your_organization", 403);
  }
}

/** What the guest paid at the venue: order gross + tip − voucher. */
const paidAtVenueCents = (original) =>
  Math.max(0, int(original.grossCents ?? original.amountCents) + int(original.tipAmountCents) - int(original.voucherAppliedCents));

/** The reverse row: the original negated; nothing was captured, so no fees move. */
function reverseRowOf(original) {
  const row = {
    transactionType: "ordering_refund",
    grossCents: -int(original.grossCents ?? original.amountCents),
    tipAmountCents: -int(original.tipAmountCents),
    voucherAppliedCents: -int(original.voucherAppliedCents),
    serviceFeeCents: 0,
    capturedCents: 0,
    commissionCents: -int(original.commissionCents),
    processingFeeCents: 0,
    gatewayCostCents: 0,
    organizerNetCents: -int(original.organizerNetCents),
    pleisNetCents: -int(original.pleisNetCents),
  };
  if (row.organizerNetCents + row.pleisNetCents + row.gatewayCostCents !== 0) {
    const err = new Error("fee_model_invariant_broken");
    err.code = "FEE_MODEL_INVARIANT";
    throw err;
  }
  return row;
}

/** What marking would do, for the confirmation dialog. */
async function previewOffAppRefund({ originalEntryId, actor }) {
  const original = mongoose.isValidObjectId(originalEntryId) ? await PaymentLedgerEntry.findById(originalEntryId).lean() : null;
  let refused = null;
  try {
    assertAllowed({ original, actor });
  } catch (err) {
    refused = { code: err.code || err.message, details: err.details || {} };
  }
  return {
    refused,
    amounts: original
      ? {
          paidAtVenueCents: paidAtVenueCents(original),
          commissionReturnedCents: int(original.commissionCents),
          paymentMethod: original.paymentMethod || null,
          billed: Boolean(original.offAppBatchId),
        }
      : null,
  };
}

async function markOffAppRefunded({ originalEntryId, note = "", actor = { role: "system" }, idempotencyKey }) {
  if (!idempotencyKey) refuse("idempotency_key_required", 400);
  const existing = await RefundAttempt.findOne({ idempotencyKey }).lean();
  if (existing) return existing;

  const original = mongoose.isValidObjectId(originalEntryId) ? await PaymentLedgerEntry.findById(originalEntryId).lean() : null;
  assertAllowed({ original, actor });
  const C = paidAtVenueCents(original);
  const row = reverseRowOf(original);
  // Not billed yet: original and reverse row both stay out of the off-app batch.
  const billed = Boolean(original.offAppBatchId);

  const attemptId = new mongoose.Types.ObjectId();
  const reverseId = new mongoose.Types.ObjectId();
  const now = new Date();
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const locked = await PaymentLedgerEntry.findOneAndUpdate(
        { _id: original._id, status: "completed", refundInFlightId: null, refundedBaseCents: { $in: [0, null] } },
        { $set: { status: "refunded", refundedBaseCents: C, refundPendingBaseCents: 0 } },
        { session, new: true },
      );
      if (!locked) refuse("already_refunded");
      const number = await allocateRefundNumber(session);

      await PaymentLedgerEntry.create(
        [
          {
            _id: reverseId,
            schemaVersion: 17,
            entryKey: `refund:${attemptId}`,
            status: "completed",
            linkedEntryId: original._id,
            orderId: original.orderId,
            orderType: original.orderType,
            module: original.module,
            organization: original.organization,
            companyOrganizer: original.companyOrganizer,
            user: original.user,
            provider: "offapp",
            amountCents: row.grossCents,
            currency: original.currency || "EUR",
            paymentStatus: "refunded",
            paymentMethod: original.paymentMethod,
            organizerSnapshot: original.organizerSnapshot,
            billingSnapshot: original.billingSnapshot,
            capturedAt: now,
            ...row,
            rates: original.rates,
            refund: {
              channel: "offapp",
              reasonCode: REASON,
              causedBy: "organizer",
              baseCents: C,
              processingFeeCents: 0,
              guestRetainedCents: 0,
              note,
              initiatedBy: actor.userId || null,
              voucherReleasedCents: 0,
              number,
              // The original was never billed: the pair nets to nothing and stays out of the batch.
              offAppNetsOriginal: !billed,
            },
            payoutStatus: original.payoutStatus,
            payoutEligibleAt: original.payoutEligibleAt || null,
            paymentChannel: "offapp",
            // Pleis issues no document for an off-app sale, so none for its refund.
            documentStatus: "NONE",
          },
        ],
        { session },
      );

      await RefundAttempt.create(
        [
          {
            _id: attemptId,
            idempotencyKey,
            module: original.module,
            originalEntryId: original._id,
            reverseEntryId: reverseId,
            orderId: original.orderId,
            monriOrderNumber: null,
            reasonCode: REASON,
            causedBy: "organizer",
            note,
            mode: "full",
            items: [],
            source: "offapp",
            channel: "offapp",
            amounts: {
              baseCents: C,
              tipCents: int(original.tipAmountCents),
              commissionCents: int(original.commissionCents),
              p1Cents: 0,
              p2Cents: 0,
              guestGetsCents: C,
              cardCents: 0,
              voucherReleasedCents: 0,
              guestRetainedCents: 0,
              refundProcessingFeeCents: 0,
              organizerCostCents: 0,
              penaltyCents: 0,
              closes: true,
            },
            actor: { userId: actor.userId || null, role: actor.role || "system", name: actor.name || "", via: actor.via || null },
            status: "approved",
            approvedAt: now,
            refundNumber: number,
          },
        ],
        { session },
      );
    });
  } catch (err) {
    if (err?.code === 11000) {
      const first = await RefundAttempt.findOne({ idempotencyKey }).lean();
      if (first) return first;
    }
    throw err;
  } finally {
    session.endSession();
  }

  const { runSideEffects } = require("./refundSideEffects");
  await runSideEffects(attemptId).catch((err) => console.error(`[offapp-refund] side effects ${attemptId}:`, err.message));
  return RefundAttempt.findById(attemptId).lean();
}

module.exports = { markOffAppRefunded, previewOffAppRefund, REASON };
