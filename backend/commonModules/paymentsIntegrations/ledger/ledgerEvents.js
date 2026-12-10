/**
 * Service-completion events that stamp payout_eligible_at on a ledger row
 * (Logging Schema v17: "payout_eligible_at is written when the SERVICE completes").
 *
 *   ordering   delivered (paid or not) → the ordering_purchase row
 *
 * Idempotent: only a row without a payout_eligible_at is touched, so a later
 * status flip never moves the date. Never throws into the caller.
 */
const PaymentLedgerEntry = require("./PaymentLedgerEntry.model");

const DELIVERED = new Set(["delivered", "completed"]);

async function markOrderingServiceCompleted(order, at = new Date()) {
  try {
    if (!order?._id || !DELIVERED.has(String(order.status || ""))) return { skipped: true };
    const res = await PaymentLedgerEntry.updateOne(
      { orderId: order._id, module: "ORDERING", payoutEligibleAt: null },
      { $set: { payoutEligibleAt: at } },
    );
    return { updated: res.modifiedCount || 0 };
  } catch (err) {
    console.error("[ledger] markOrderingServiceCompleted:", err.message);
    return { skipped: true, error: err.message };
  }
}

module.exports = { markOrderingServiceCompleted };
