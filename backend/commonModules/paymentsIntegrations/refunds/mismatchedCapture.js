/**
 * Monri captured a different amount than the order expects (Monri v1.9 §6.4,
 * reason duplicate_or_mismatch, cause pleis). Found by the payment reconcile
 * (monriReconcileService.reconcileOne), which used to leave it for review.
 *
 *   captured more than expected   the order is fulfilled with the expected amount;
 *                                 the extra is refunded
 *   captured less than expected   the order is not fulfilled; everything captured
 *                                 is refunded
 *
 * The unexpected money gets its own purchase row (entryKey extra_capture:<orderNumber>)
 * with no commission and no processing fee, EXCLUDED from payout, and a refund with
 * cause pleis reverses it; the organizer's figures are untouched and Pleis carries
 * the Monri fees. Idempotent per Monri order number.
 */
const mongoose = require("mongoose");
const PaymentLedgerEntry = require("../ledger/PaymentLedgerEntry.model");
const MonriTransaction = require("../monri/MonriTransaction");
const fee = require("../ledger/feeModel");
const { resolveRates } = require("../ledger/rateResolver");
const { startRefund } = require("./refundEngine");

const enabled = () => process.env.REFUNDS_V19_ENABLED === "true";
const MODULE_OF = { menuorders: "ORDERING", userreservations: "RESERVATION", ticketingbookings: "TICKETING" };
const PURCHASE_OF = { ORDERING: "ordering_purchase", RESERVATION: "reservation_purchase", TICKETING: "ticketing_purchase" };

/** Write (once) the purchase row of the unexpected money. */
async function extraCaptureRow({ tx, module, extraCents }) {
  const { resolveCaptureAmounts } = require("../ledger/ledgerWriter");
  const ctx = await resolveCaptureAmounts(tx.orderType, tx.orderNumber).catch(() => ({}));
  const rates = await resolveRates({ module });
  const gateway = fee.pct(extraCents, rates.gateway);
  const row = fee.assertInvariant(
    {
      transactionType: PURCHASE_OF[module],
      grossCents: extraCents,
      tipAmountCents: 0,
      voucherAppliedCents: 0,
      serviceFeeCents: 0,
      capturedCents: extraCents,
      commissionCents: 0,
      processingFeeCents: 0,
      gatewayCostCents: gateway,
      organizerNetCents: extraCents,
      pleisNetCents: -gateway,
    },
    extraCents,
  );
  const key = `extra_capture:${tx.orderNumber}`;
  const now = new Date();
  return PaymentLedgerEntry.findOneAndUpdate(
    { entryKey: key },
    {
      $setOnInsert: {
        schemaVersion: 17,
        entryKey: key,
        orderId: new mongoose.Types.ObjectId(String(tx.orderNumber)),
        orderType: tx.orderType,
        module,
        organization: ctx.organization || null,
        companyOrganizer: ctx.companyOrganizer || null,
        user: ctx.user || tx.userId || null,
        provider: "monri",
        providerTransactionId: tx.monriTransactionId || null,
        amountCents: extraCents,
        paymentStatus: "paid",
        status: "completed",
        capturedAt: now,
        ...row,
        rates: { commission: 0, processing: 0, gateway: rates.gateway, floorCents: null, capCents: null, source: "extra_capture" },
        notes: `Monri captured ${tx.capturedAmount} instead of ${tx.amount} (minor units); the difference is refunded`,
        // Never paid out to the organizer; its refund row copies this.
        payoutStatus: "EXCLUDED",
        exclusionReason: "EXTRA_CAPTURE",
        paymentChannel: "pleis",
        documentStatus: "NONE",
      },
    },
    { upsert: true, new: true },
  ).lean();
}

/**
 * tx: the MonriTransaction (lean); remoteAmount: what Monri reports as captured (minor units).
 * Returns { action: "fulfil_and_refund_extra" | "refund_all" | "skipped", refund? }.
 */
async function handleMismatchedCapture({ tx, remoteAmount }) {
  const module = MODULE_OF[tx.orderType];
  if (!enabled() || !module || !mongoose.isValidObjectId(String(tx.orderNumber))) {
    return { action: "skipped", reason: !enabled() ? "refunds_v19_disabled" : "unsupported_order_type" };
  }
  const expected = Number(tx.amount);
  const captured = Number(remoteAmount);
  if (!(captured > 0) || captured === expected) return { action: "skipped", reason: "no_mismatch" };

  const overpaid = captured > expected;
  const extraCents = overpaid ? captured - expected : captured;
  const fresh = await MonriTransaction.findOneAndUpdate(
    { orderNumber: tx.orderNumber },
    { $set: { capturedAmount: captured } },
    { new: true },
  ).lean();

  const original = await extraCaptureRow({ tx: fresh, module, extraCents });
  let refund;
  try {
    const attempt = await startRefund({
      originalEntryId: original._id,
      mode: "full",
      reasonCode: "duplicate_or_mismatch",
      actor: { role: "system", via: "system" },
      source: "mismatch",
      idempotencyKey: `auto:mismatch:${tx.orderNumber}`,
    });
    refund = { status: attempt.status, attemptId: attempt._id, number: attempt.refundNumber || null };
  } catch (err) {
    refund = { status: "not_started", code: err.code || err.message };
    console.error("[mismatch-capture] refund not started", tx.orderNumber, refund.code);
  }
  await MonriTransaction.updateOne({ orderNumber: tx.orderNumber }, { $set: { mismatchHandledAt: new Date() } });
  return { action: overpaid ? "fulfil_and_refund_extra" : "refund_all", extraCents, refund };
}

module.exports = { handleMismatchedCapture };
