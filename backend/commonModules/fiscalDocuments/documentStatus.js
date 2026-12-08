/**
 * transactions.document_status (Logging Schema v17; Billko v3.5 §13.3):
 * NONE (terminal and correct, e.g. off-app), PENDING, GENERATED, FAILED.
 *
 *   purchase rows   set by the fiscal-documents job: GENERATED once the payment
 *                   confirmation (ordering, reservation) or the ticket invoices
 *                   exist, FAILED when the job throws. The sweeper retries
 *                   FAILED and fills rows whose documents exist.
 *   reverse rows    GENERATED once the cancellation confirmation (ordering,
 *                   reservation) is issued; a ticket refund waits for the
 *                   Billko storno (phase 5).
 * NONE is never overwritten.
 */
const PaymentLedgerEntry = require("../paymentsIntegrations/ledger/PaymentLedgerEntry.model");

const PURCHASE_TYPES = ["ordering_purchase", "reservation_purchase", "ticketing_purchase"];
const MODULE_BY_JOB = {
  ordering_confirmation: "ORDERING",
  reservation_confirmation: "RESERVATION",
  ticketing_invoices: "TICKETING",
};

/** Purchase rows of one order. */
async function markPurchaseDocumentStatus({ module, orderId }, status) {
  if (!module || !orderId) return 0;
  const set = { documentStatus: status };
  if (status === "GENERATED") set.documentGeneratedAt = new Date();
  const res = await PaymentLedgerEntry.updateMany(
    {
      module,
      orderId,
      transactionType: { $in: PURCHASE_TYPES },
      // A late failing retry never downgrades documents that exist.
      documentStatus: { $nin: status === "FAILED" ? ["NONE", "FAILED", "GENERATED"] : ["NONE", status] },
    },
    { $set: set },
  );
  return res.modifiedCount || 0;
}

async function markEntryDocumentStatus(entryId, status) {
  if (!entryId) return 0;
  const set = { documentStatus: status };
  if (status === "GENERATED") set.documentGeneratedAt = new Date();
  const res = await PaymentLedgerEntry.updateOne(
    { _id: entryId, documentStatus: { $nin: status === "FAILED" ? ["NONE", "FAILED", "GENERATED"] : ["NONE", status] } },
    { $set: set },
  );
  return res.modifiedCount || 0;
}

/** After a fiscal-documents job: did it produce the documents of the payment? */
async function recordJobOutcome(job, result, error) {
  const module = MODULE_BY_JOB[job?.kind];
  if (!module) return;
  try {
    if (error) {
      await markPurchaseDocumentStatus({ module, orderId: job.orderId }, "FAILED");
      return;
    }
    const invoices = Array.isArray(result) ? result : result?.invoices || [];
    const produced = Boolean(result?.confirmation) || invoices.filter(Boolean).length > 0;
    if (produced) await markPurchaseDocumentStatus({ module, orderId: job.orderId }, "GENERATED");
  } catch (err) {
    console.warn("[document-status]", job?.kind, job?.orderId, err.message);
  }
}

module.exports = { markPurchaseDocumentStatus, markEntryDocumentStatus, recordJobOutcome, PURCHASE_TYPES };
