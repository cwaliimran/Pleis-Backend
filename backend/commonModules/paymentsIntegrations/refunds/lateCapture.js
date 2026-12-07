/**
 * Late capture (Monri v1.9 §6.4, reason late_capture, cause pleis): Monri
 * captured a payment after its order / reservation / ticket order was already
 * closed (expired, cancelled, rejected). The money is recorded as a purchase row
 * and refunded in full through the engine, so the pair nets to zero for the
 * organizer and Pleis carries the Monri fees. Nothing is fulfilled.
 *
 * Idempotent: the purchase row is keyed by order, the refund by
 * auto:<MODULE>:<orderId>:late_capture.
 */
const { startRefund, loadOriginal } = require("./refundEngine");

const enabled = () => process.env.REFUNDS_V19_ENABLED === "true";

const ORDER_TYPE = { ORDERING: "menuorders", RESERVATION: "userreservations", TICKETING: "ticketingbookings" };

async function refundLateCapture({ module, orderId, transactionId = null, paymentMethod, ledger = {} }) {
  if (!enabled()) return { skipped: "refunds_v19_disabled" };
  const { recordPaidCaptureLedger } = require("../ledger/ledgerWriter");
  if (!(await loadOriginal({ module, orderId }))) {
    const written = await recordPaidCaptureLedger({
      orderId,
      orderType: ORDER_TYPE[module],
      module,
      paymentStatus: "paid",
      paymentMethod,
      providerTransactionId: transactionId,
      ...ledger,
    });
    if (written?.skipped) {
      console.error("[late-capture] purchase row not written", module, String(orderId), written.reason, written.error || "");
    }
  }
  try {
    const attempt = await startRefund({
      module,
      orderId,
      mode: "full",
      reasonCode: "late_capture",
      actor: { role: "system", via: "system" },
      source: "late_capture",
      idempotencyKey: `auto:${module}:${orderId}:late_capture`,
    });
    return { status: attempt.status, attemptId: attempt._id, number: attempt.refundNumber || null };
  } catch (err) {
    console.error("[late-capture] refund not started", module, String(orderId), err.code || err.message);
    return { status: "not_started", code: err.code || err.message };
  }
}

module.exports = { refundLateCapture };
