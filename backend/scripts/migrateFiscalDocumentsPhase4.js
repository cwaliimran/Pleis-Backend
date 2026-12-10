/**
 * Phase 4 (fiscal documents + refund email) data migration. Dry run by default.
 *
 *   1. Index: drop the unique { orderId, module, cancelsConfirmationId } index
 *      (one cancellation per original) and build the new one keyed on the
 *      reverse row, so partial refunds each get their cancellation confirmation.
 *   2. Link: a cancellation issued before phase 4 by the refund engine gets the
 *      reverse row of the refund that issued it (attempt.sideEffects.confirmation).
 *   3. Backfill: an approved ordering / reservation refund without its
 *      cancellation confirmation gets one now (not emailed). Only the
 *      confirmation side effect runs: no push, no refund email.
 *   4. document_status: purchase rows whose documents exist → GENERATED; reverse
 *      rows with their cancellation confirmation → GENERATED; failed (declined)
 *      reverse rows → NONE.
 *
 * Usage:  NODE_ENV=dev node backend/scripts/migrateFiscalDocumentsPhase4.js [--apply]
 */
const path = require("path");
const NODE_ENV = process.env.NODE_ENV || "dev";
require("dotenv").config({ path: path.join(__dirname, "..", "..", `.env.${NODE_ENV}`), override: true });
require("module-alias/register");
const mongoose = require("mongoose");

const APPLY = process.argv.includes("--apply");
const OLD_INDEX = "orderId_1_module_1_cancelsConfirmationId_1";

(async () => {
  const uri = process.env.BASE_URL;
  if (!uri) throw new Error("No Mongo URI in the environment file");
  await mongoose.connect(uri);
  const PaymentConfirmation = require("../commonModules/fiscalDocuments/models/PaymentConfirmation.model");
  const PaymentLedgerEntry = require("../commonModules/paymentsIntegrations/ledger/PaymentLedgerEntry.model");
  const RefundAttempt = require("../commonModules/paymentsIntegrations/refunds/RefundAttempt.model");
  const BillkoInvoice = require("../commonModules/fiscalDocuments/models/BillkoInvoice.model");
  const { cancelConfirmation, emailContext } = require("../commonModules/paymentsIntegrations/refunds/refundSideEffects");
  const { markPurchaseDocumentStatus, markEntryDocumentStatus } = require("../commonModules/fiscalDocuments/documentStatus");
  const out = { apply: APPLY, db: mongoose.connection.name, index: null, linked: 0, backfilled: [], backfillErrors: [], purchaseGenerated: 0, reverseGenerated: 0 };

  try {
    /* 1. index */
    const indexes = await PaymentConfirmation.collection.indexes();
    const hasOld = indexes.some((i) => i.name === OLD_INDEX);
    out.index = hasOld ? (APPLY ? "dropped old index" : "would drop old index") : "old index absent";
    if (APPLY) {
      if (hasOld) await PaymentConfirmation.collection.dropIndex(OLD_INDEX);
      await PaymentConfirmation.createIndexes();
    }

    /* 2 + 3. refunds */
    const attempts = await RefundAttempt.find({
      status: "approved",
      module: { $in: ["ORDERING", "RESERVATION"] },
      reverseEntryId: { $ne: null },
    }).lean();
    for (const attempt of attempts) {
      const already = await PaymentConfirmation.findOne({ reverseEntryId: attempt.reverseEntryId }).select("_id").lean();
      if (already) continue;
      const issuedNumber = attempt.sideEffects?.confirmation?.confirmationNumber;
      if (issuedNumber) {
        const legacy = await PaymentConfirmation.findOne({ confirmationNumber: issuedNumber, reverseEntryId: null }).select("_id").lean();
        if (legacy) {
          out.linked += 1;
          if (APPLY) {
            await PaymentConfirmation.updateOne(
              { _id: legacy._id },
              { $set: { reverseEntryId: attempt.reverseEntryId, refundNumber: attempt.refundNumber || null } },
            );
            await markEntryDocumentStatus(attempt.reverseEntryId, "GENERATED");
          }
          continue;
        }
      }
      const original = await PaymentLedgerEntry.findById(attempt.originalEntryId).lean();
      const hasConfirmation = await PaymentConfirmation.exists({ orderId: attempt.orderId, cancelsConfirmationId: null });
      if (!original || !hasConfirmation) continue;
      if (!APPLY) {
        out.backfilled.push({ attempt: String(attempt._id), refundNumber: attempt.refundNumber, closes: Boolean(attempt.amounts?.closes), dryRun: true });
        continue;
      }
      try {
        const ctx = await emailContext(attempt, original, attempt.sideEffects?.record || null);
        const res = await cancelConfirmation(attempt, ctx);
        await RefundAttempt.updateOne(
          { _id: attempt._id },
          { $set: { "sideEffects.confirmation": { ...res, doneAt: new Date(), backfilledBy: "migrateFiscalDocumentsPhase4" } } },
        );
        out.backfilled.push({ attempt: String(attempt._id), refundNumber: attempt.refundNumber, ...res });
      } catch (err) {
        out.backfillErrors.push({ attempt: String(attempt._id), error: err.message });
      }
    }

    /* 4. document_status */
    const pending = await PaymentLedgerEntry.find(
      { documentStatus: { $in: ["PENDING", "FAILED"] }, transactionType: { $in: ["ordering_purchase", "reservation_purchase", "ticketing_purchase"] } },
      { module: 1, orderId: 1 },
    ).lean();
    const ids = pending.map((p) => p.orderId);
    const documented = new Set(
      [
        ...(await PaymentConfirmation.distinct("orderId", { orderId: { $in: ids }, cancelsConfirmationId: null })),
        ...(await BillkoInvoice.distinct("orderId", { orderId: { $in: ids }, kind: { $in: ["tickets", "service_fee", "menu_items", "reservation"] } })),
      ].map(String),
    );
    for (const p of pending) {
      if (!documented.has(String(p.orderId))) continue;
      out.purchaseGenerated += APPLY ? await markPurchaseDocumentStatus({ module: p.module, orderId: p.orderId }, "GENERATED") : 1;
    }
    const withCancel = await PaymentConfirmation.distinct("reverseEntryId", { reverseEntryId: { $ne: null } });
    const reverses = await PaymentLedgerEntry.find({ _id: { $in: withCancel }, documentStatus: { $in: ["PENDING", "FAILED"] } }, { _id: 1 }).lean();
    for (const r of reverses) out.reverseGenerated += APPLY ? await markEntryDocumentStatus(r._id, "GENERATED") : 1;

    // Declined / failed refunds never get a document: NONE (terminal).
    const failedReverses = await PaymentLedgerEntry.countDocuments({ refund: { $exists: true }, status: "failed", documentStatus: { $ne: "NONE" } });
    out.failedReverseNone = failedReverses;
    if (APPLY && failedReverses) {
      await PaymentLedgerEntry.updateMany({ refund: { $exists: true }, status: "failed", documentStatus: { $ne: "NONE" } }, { $set: { documentStatus: "NONE" } });
    }

    console.log(JSON.stringify(out, null, 2));
  } finally {
    await mongoose.disconnect();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
