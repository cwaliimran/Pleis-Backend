/**
 * What the guest app shows about refunds of an order (plan 02-refunds §5):
 * "Refund processing", "Refunded €8.00" (partly) or "Refunded", and one entry
 * per refund with the method and any cancel fee kept. Chargebacks are left out:
 * the guest's bank handled those.
 */
const RefundAttempt = require("./RefundAttempt.model");

const LIVE = ["pending", "waiting_live_switch", "retry", "unknown", "approved"];

function methodOf(attempt) {
  if (attempt.channel === "voucher") return "voucher";
  return "card";
}

function summarize(attempts, capturedCents = null) {
  const list = attempts
    .filter((a) => a.channel !== "chargeback")
    .map((a) => ({
      number: a.refundNumber || null,
      status: a.status === "approved" ? "refunded" : "processing",
      amountCents: Number(a.amounts?.guestGetsCents || 0) + Number(a.amounts?.voucherReleasedCents || 0),
      cancelFeeCents: Number(a.amounts?.guestRetainedCents || 0),
      method: methodOf(a),
      reasonCode: a.reasonCode,
      at: a.approvedAt || a.createdAt,
      // An extra / mismatched capture refund closes its own row, not the order.
      closes: Boolean(a.amounts?.closes) && a.source !== "mismatch",
    }));
  if (!list.length) return null;
  const refundedCents = list.filter((r) => r.status === "refunded").reduce((n, r) => n + r.amountCents, 0);
  const processingCents = list.filter((r) => r.status === "processing").reduce((n, r) => n + r.amountCents, 0);
  const closed = list.some((r) => r.status === "refunded" && r.closes);
  const state = processingCents > 0 ? "refund_processing" : closed ? "refunded" : refundedCents > 0 ? "partly_refunded" : null;
  return { state, refundedCents, processingCents, capturedCents, refunds: list };
}

const SELECT = "orderId status channel source refundNumber reasonCode amounts.guestGetsCents amounts.voucherReleasedCents amounts.guestRetainedCents amounts.closes approvedAt createdAt";

async function refundSummaryFor({ module, orderId }) {
  const attempts = await RefundAttempt.find({ module, orderId, status: { $in: LIVE } }).sort({ createdAt: 1 }).select(SELECT).lean();
  return summarize(attempts);
}

/** Many orders at once (list screens): Map orderId → summary. */
async function refundSummariesFor({ module, orderIds }) {
  const out = new Map();
  if (!orderIds?.length) return out;
  const attempts = await RefundAttempt.find({ module, orderId: { $in: orderIds }, status: { $in: LIVE } })
    .sort({ createdAt: 1 })
    .select(SELECT)
    .lean();
  const byOrder = new Map();
  for (const a of attempts) {
    const k = String(a.orderId);
    if (!byOrder.has(k)) byOrder.set(k, []);
    byOrder.get(k).push(a);
  }
  for (const [k, list] of byOrder) out.set(k, summarize(list));
  return out;
}

module.exports = { refundSummaryFor, refundSummariesFor };
