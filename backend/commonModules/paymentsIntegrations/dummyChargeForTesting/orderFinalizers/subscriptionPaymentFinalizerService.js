const { fireAndForget } = require("../../../../helperUtils/responseUtil");
const { enqueueFiscalDocument } = require("../../../../bullmq/queues");
const { syncMonriTransactionStatus } = require("../../monri/monriRepository");
const {
  recordPaidCaptureLedger,
} = require("../../ledger/ledgerWriter");

const subscriptionPaymentFinalizerService = async ({ transaction, result }) => {
  if (!transaction?._id && !transaction?.orderNumber) {
    throw new Error("subscription_transaction_required");
  }
  if (result?.status !== "paid") {
    if (result?.status && transaction.orderNumber) {
      await syncMonriTransactionStatus(transaction.orderNumber, result.status, {
        ...(result.transactionId && {
          monriTransactionId: String(result.transactionId),
        }),
      }).catch((err) =>
        console.error("[monri-sync] subscription:", err.message),
      );
    }
    return { skipped: true, reason: `status_${result?.status || "unknown"}` };
  }

  if (transaction.orderNumber) {
    await syncMonriTransactionStatus(transaction.orderNumber, "paid", {
      ...(result.transactionId && {
        monriTransactionId: String(result.transactionId),
      }),
    }).catch((err) =>
      console.error("[monri-sync] subscription paid:", err.message),
    );
  }

  // Company subscription payment (Subscription spec v3.5): applied on the company record,
  // which mirrors the user's activeSubscription itself.
  const { applyPaidTransaction } = require("../../../subscriptions/company/subscriptionPayments");
  const companyApplied = transaction.orderNumber
    ? await applyPaidTransaction(transaction.orderNumber).catch((err) => {
        console.error("[subscription-finalizer] company subscription:", err.message);
        return null;
      })
    : null;

  fireAndForget(
    enqueueFiscalDocument({
      kind: "subscription_invoice",
      orderId: transaction.orderNumber || transaction._id,
    }),
    "FISCAL_SUBSCRIPTION_INVOICE",
  );

  // Subscription is Pleis B2B revenue — EXCLUDED from organizer payout (idempotent).
  const subOrderId = transaction.orderNumber || transaction._id;
  if (subOrderId) {
    const writeLedger = async () => {
      const written = await recordPaidCaptureLedger({
        orderId: subOrderId,
        orderType: "subscription",
        module: "SUBSCRIPTION",
        user: transaction.userId,
        // The Company the subscription belongs to (the organizer sees his own rows).
        companyOrganizer: transaction.userId,
        amountCents:
          transaction.amountCents != null
            ? transaction.amountCents
            : Math.round(Number(transaction.amount || 0)),
        paymentStatus: "paid",
        paymentMethod: transaction.paymentMethod,
        providerTransactionId:
          result.transactionId || transaction.monriTransactionId,
      });
      if (companyApplied?.ledger) {
        const PaymentLedgerEntry = require("../../ledger/PaymentLedgerEntry.model");
        await PaymentLedgerEntry.updateOne(
          { orderId: subOrderId, module: "SUBSCRIPTION" },
          { $set: { subscription: companyApplied.ledger, companyOrganizer: transaction.userId } },
        );
      }
      return written;
    };
    fireAndForget(writeLedger(), "LEDGER_SUBSCRIPTION_CAPTURE");
  }

  return { handled: true };
};

module.exports = { subscriptionPaymentFinalizerService };
