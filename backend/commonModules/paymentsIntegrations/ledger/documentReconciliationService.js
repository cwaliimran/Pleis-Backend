/**
 * Daily document reconciliation — Requirement Set v13.8 #25, Billko v2.9 §13.3.
 *
 *   1. No document of any kind may exist for a payment that never reached a
 *      captured state. Every payment confirmation and every guest-payment
 *      Billko invoice is checked against its payment. Reported as
 *      DOCUMENT_WITHOUT_CAPTURE.
 *   2. Every captured payment Pleis collected (payout track) must have either
 *      a Billko invoice or a payment confirmation. Reported as
 *      CAPTURE_WITHOUT_DOCUMENT once the capture is older than the grace
 *      period, so documents still being generated are not reported.
 *
 * "Captured" means: the payment ledger has a row for (module, orderId) — the
 * ledger is written only on a captured payment (#10) — or the order itself is
 * paid / refunded. Exceptions are stored in documentreconciliationreports and
 * logged; nothing is changed or deleted.
 *
 * Commission invoices, refund stornos and subscription invoices are not tied to
 * a guest capture in the payment ledger and are not part of check 1.
 */
const mongoose = require("mongoose");
const PaymentLedgerEntry = require("./PaymentLedgerEntry.model");
const PaymentConfirmation = require("../../fiscalDocuments/models/PaymentConfirmation.model");
const BillkoInvoice = require("../../fiscalDocuments/models/BillkoInvoice.model");
const DocumentReconciliationReport = require("./DocumentReconciliationReport.model");

const CAPTURE_GRACE_MS = 6 * 60 * 60 * 1000; // documents are generated within minutes; 6 h is generous
const CAPTURED_ORDER_STATUSES = ["paid", "refunded", "partiallyRefunded", "partially_refunded"];
const MAX_EXCEPTIONS_STORED = 500;

/** BillkoInvoice.orderType → ledger module + order collection. */
const INVOICE_ORDER_TYPES = {
  menuorders: { module: "ORDERING", collection: "menuorders" },
  userreservations: { module: "RESERVATION", collection: "userreservations" },
  ticketingbookings: { module: "TICKETING", collection: "ticketingorders" },
};
/** PaymentConfirmation.module → order collection. */
const CONFIRMATION_COLLECTION = {
  ORDERING: "menuorders",
  RESERVATION: "userreservations",
  TICKETING: "ticketingorders",
};

const key = (module, orderId) => `${module}:${String(orderId)}`;

/** Set of "MODULE:orderId" pairs that reached a captured state. */
const loadCapturedPairs = async (pairs) => {
  const captured = new Set();
  if (!pairs.length) return captured;

  const byModule = {};
  for (const { module, orderId } of pairs) (byModule[module] ||= []).push(orderId);

  for (const [module, ids] of Object.entries(byModule)) {
    const rows = await PaymentLedgerEntry.find({ module, orderId: { $in: ids } }, { orderId: 1 }).lean();
    rows.forEach((row) => captured.add(key(module, row.orderId)));
  }

  // Fallback for payments captured before the ledger existed: the order's own status.
  const db = mongoose.connection.db;
  for (const { module, orderId, collection } of pairs) {
    if (captured.has(key(module, orderId)) || !collection) continue;
    const order = await db
      .collection(collection)
      .findOne({ _id: orderId }, { projection: { paymentStatus: 1, "paymentDetails.paymentStatus": 1 } });
    const status = order?.paymentStatus || order?.paymentDetails?.paymentStatus;
    if (CAPTURED_ORDER_STATUSES.includes(status)) captured.add(key(module, orderId));
  }
  return captured;
};

const runDocumentReconciliation = async ({ now = new Date(), trigger = "cron" } = {}) => {
  const exceptions = [];

  /* ---------- 1. documents without a captured payment ---------- */
  const confirmations = await PaymentConfirmation.find(
    { status: { $ne: "CANCELLED" } },
    { confirmationNumber: 1, module: 1, orderId: 1, orderReference: 1, issuedAt: 1 },
  ).lean();
  const invoices = await BillkoInvoice.find(
    { orderType: { $in: Object.keys(INVOICE_ORDER_TYPES) }, kind: { $nin: ["refund_storno", "commission"] } },
    { kind: 1, orderType: 1, orderId: 1, orderNumber: 1, invoiceNumber: 1, status: 1, createdAt: 1 },
  ).lean();

  const pairs = [
    ...confirmations.map((c) => ({ module: c.module, orderId: c.orderId, collection: CONFIRMATION_COLLECTION[c.module] })),
    ...invoices.map((i) => ({
      module: INVOICE_ORDER_TYPES[i.orderType].module,
      orderId: i.orderId,
      collection: INVOICE_ORDER_TYPES[i.orderType].collection,
    })),
  ];
  const captured = await loadCapturedPairs(pairs);

  for (const c of confirmations) {
    if (captured.has(key(c.module, c.orderId))) continue;
    exceptions.push({
      code: "DOCUMENT_WITHOUT_CAPTURE",
      documentType: "payment_confirmation",
      documentId: c._id,
      documentNumber: c.confirmationNumber,
      module: c.module,
      orderId: c.orderId,
      orderReference: c.orderReference || "",
      issuedAt: c.issuedAt || null,
    });
  }
  for (const i of invoices) {
    const module = INVOICE_ORDER_TYPES[i.orderType].module;
    if (captured.has(key(module, i.orderId))) continue;
    exceptions.push({
      code: "DOCUMENT_WITHOUT_CAPTURE",
      documentType: `billko_invoice:${i.kind}`,
      documentId: i._id,
      documentNumber: i.invoiceNumber || "",
      module,
      orderId: i.orderId,
      orderReference: i.orderNumber || "",
      issuedAt: i.createdAt || null,
    });
  }

  /* ---------- 2. captured Pleis payments without any document ---------- */
  const capturedRows = await PaymentLedgerEntry.find(
    {
      paymentChannel: "pleis",
      module: { $in: ["ORDERING", "RESERVATION", "TICKETING"] },
      capturedAt: { $lte: new Date(now.getTime() - CAPTURE_GRACE_MS) },
    },
    { module: 1, orderId: 1, capturedAt: 1, amountCents: 1 },
  ).lean();
  if (capturedRows.length) {
    const ids = capturedRows.map((r) => r.orderId);
    const [withConfirmation, withInvoice] = await Promise.all([
      PaymentConfirmation.distinct("orderId", { orderId: { $in: ids } }),
      BillkoInvoice.distinct("orderId", { orderId: { $in: ids } }),
    ]);
    const documented = new Set([...withConfirmation, ...withInvoice].map(String));
    for (const row of capturedRows) {
      if (documented.has(String(row.orderId))) continue;
      exceptions.push({
        code: "CAPTURE_WITHOUT_DOCUMENT",
        documentType: "",
        documentId: null,
        documentNumber: "",
        module: row.module,
        orderId: row.orderId,
        orderReference: "",
        issuedAt: row.capturedAt || null,
      });
    }
  }

  /* ---------- 3. confirmations: stored PDF, email bounces ---------- */
  const confirmationIssues = await PaymentConfirmation.find(
    {
      issuedAt: { $lte: new Date(now.getTime() - CAPTURE_GRACE_MS) },
      $or: [{ pdfFileUrl: { $in: ["", null] }, pdfStorageKey: { $in: ["", null] } }, { deliveryStatus: "bounced" }],
    },
    { confirmationNumber: 1, module: 1, orderId: 1, orderReference: 1, issuedAt: 1, pdfFileUrl: 1, pdfStorageKey: 1, deliveryStatus: 1, cancelsConfirmationId: 1 },
  ).lean();
  for (const c of confirmationIssues) {
    const base = {
      documentType: c.cancelsConfirmationId ? "cancellation_confirmation" : "payment_confirmation",
      documentId: c._id,
      documentNumber: c.confirmationNumber,
      module: c.module,
      orderId: c.orderId,
      orderReference: c.orderReference || "",
      issuedAt: c.issuedAt || null,
    };
    if (!c.pdfFileUrl && !c.pdfStorageKey) exceptions.push({ code: "CONFIRMATION_WITHOUT_PDF", ...base });
    if (c.deliveryStatus === "bounced") exceptions.push({ code: "CONFIRMATION_EMAIL_BOUNCED", ...base, note: "Hard bounce: flag for operations; the document stays in the app" });
  }

  /* ---------- 4. approved refunds: documents and refund email ---------- */
  const { isBillkoStornoEnabled, isBillkoFiscalizeEnabled } = require("../billko/billkoClient");
  const fiscalizeOff = !isBillkoFiscalizeEnabled();
  const stornoOff = fiscalizeOff || !isBillkoStornoEnabled();
  const reverses = await PaymentLedgerEntry.find(
    {
      refund: { $exists: true },
      status: "completed",
      module: { $in: ["ORDERING", "RESERVATION", "TICKETING"] },
      capturedAt: { $lte: new Date(now.getTime() - CAPTURE_GRACE_MS) },
    },
    { module: 1, orderId: 1, capturedAt: 1, refund: 1, linkedEntryId: 1 },
  ).lean();
  const reverseIds = reverses.map((r) => r._id);
  const refundOrderIds = [...new Set(reverses.map((r) => String(r.orderId)))].map((id) => new mongoose.Types.ObjectId(id));
  const [cancellations, refundInvoices, originalConfirmations] = await Promise.all([
    PaymentConfirmation.find({ reverseEntryId: { $in: reverseIds } }, { reverseEntryId: 1 }).lean(),
    BillkoInvoice.find(
      { orderId: { $in: refundOrderIds } },
      { kind: 1, orderId: 1, orderNumber: 1, invoiceNumber: 1, reverseEntryId: 1, cancelsInvoiceId: 1, status: 1, createdAt: 1 },
    ).lean(),
    PaymentConfirmation.find({ orderId: { $in: refundOrderIds }, cancelsConfirmationId: null }, { orderId: 1 }).lean(),
  ]);
  const cancelled = new Set(cancellations.map((c) => String(c.reverseEntryId)));
  const confirmedOrders = new Set(originalConfirmations.map((c) => String(c.orderId)));
  const invoicesOf = (orderId) => refundInvoices.filter((i) => String(i.orderId) === String(orderId));

  for (const r of reverses) {
    const base = {
      documentType: "refund",
      documentId: null,
      documentNumber: r.refund?.number || "",
      module: r.module,
      orderId: r.orderId,
      orderReference: "",
      issuedAt: r.capturedAt || null,
      ledgerEntryId: r._id,
    };
    if (r.module === "TICKETING") {
      // §13.3: a ticket refund has the storno or correction of the ticket invoice, when the
      // ticket invoice existed at the refund (it is issued at the first check-in; a ticket
      // refunded before that is left off it and needs no document).
      const inv = invoicesOf(r.orderId);
      const ticketInvoice = inv.find((i) => i.kind === "tickets" && i.createdAt && i.createdAt <= (r.capturedAt || now));
      const hasDoc = inv.some(
        (i) =>
          ["ticket_storno", "ticket_correction"].includes(i.kind) && String(i.reverseEntryId || "") === String(r._id),
      ) || (r.refund?.billkoKind && ["ticket_storno", "ticket_correction"].includes(r.refund.billkoKind));
      if (ticketInvoice && !hasDoc) {
        exceptions.push({
          code: "REFUND_WITHOUT_DOCUMENT",
          ...base,
          documentType: "ticket_storno",
          ...(stornoOff ? { expected: true, note: "BILLKO_STORNO_ENABLED is off" } : {}),
        });
      }
    } else if (confirmedOrders.has(String(r.orderId)) && !cancelled.has(String(r._id))) {
      exceptions.push({ code: "REFUND_WITHOUT_DOCUMENT", ...base, documentType: "cancellation_confirmation" });
    }
    if (r.module === "RESERVATION" && r.refund?.causedBy === "guest" && Number(r.refund?.guestRetainedCents) > 0) {
      if (!invoicesOf(r.orderId).some((i) => i.kind === "cancel_fee" && String(i.reverseEntryId || "") === String(r._id))) {
        exceptions.push({
          code: "CANCEL_FEE_INVOICE_MISSING",
          ...base,
          documentType: "cancel_fee_invoice",
          ...(fiscalizeOff ? { expected: true, note: "BILLKO_FISCALIZE_ENABLED is off" } : {}),
        });
      }
    }
    if (r.refund?.channel !== "chargeback") {
      if (!r.refund?.emailSentAt) exceptions.push({ code: "REFUND_WITHOUT_EMAIL", ...base, documentType: "refund_email" });
      else if (r.refund?.emailDeliveryStatus === "bounced") {
        exceptions.push({ code: "REFUND_EMAIL_BOUNCED", ...base, documentType: "refund_email", note: "Hard bounce: resend or contact the guest" });
      }
    }
  }

  /* ---------- 5. tickets: the service fee is never refunded, so it has no storno ---------- */
  // A storno is stored as `<orderNumber of the invoice it cancels>-RST-<n>` (documentService).
  const serviceFeeNumbers = await BillkoInvoice.distinct("orderNumber", { orderType: "ticketingbookings", kind: "service_fee" });
  const ticketNumbers = new Set(await BillkoInvoice.distinct("orderNumber", { orderType: "ticketingbookings", kind: "tickets" }));
  const feeOnly = serviceFeeNumbers.filter((n) => n && !ticketNumbers.has(n));
  if (feeOnly.length) {
    const escape = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const stornos = await BillkoInvoice.find(
      { kind: "refund_storno", orderNumber: { $in: feeOnly.map((n) => new RegExp(`^${escape(n)}-RST-`)) } },
      { orderId: 1, invoiceNumber: 1, createdAt: 1 },
    ).lean();
    for (const st of stornos) {
      exceptions.push({ code: "SERVICE_FEE_STORNO", documentType: "billko_invoice:refund_storno", documentId: st._id, documentNumber: st.invoiceNumber || "", module: "TICKETING", orderId: st.orderId, orderReference: "", issuedAt: st.createdAt || null, note: "The ticket service fee is never refunded" });
    }
  }

  /* ---------- 5b. the service fee invoice is never cancelled (phase 5 documents) ---------- */
  const feeInvoiceIds = await BillkoInvoice.distinct("_id", { kind: "service_fee" });
  if (feeInvoiceIds.length) {
    const feeStornos = await BillkoInvoice.find(
      { cancelsInvoiceId: { $in: feeInvoiceIds } },
      { kind: 1, orderId: 1, invoiceNumber: 1, createdAt: 1 },
    ).lean();
    for (const st of feeStornos) {
      exceptions.push({ code: "SERVICE_FEE_STORNO", documentType: `billko_invoice:${st.kind}`, documentId: st._id, documentNumber: st.invoiceNumber || "", module: "TICKETING", orderId: st.orderId, orderReference: "", issuedAt: st.createdAt || null, note: "The ticket service fee is never refunded" });
    }
  }

  /* ---------- 6. no storno for a refund Monri declined ---------- */
  const failedReverseIds = await PaymentLedgerEntry.distinct("_id", { refund: { $exists: true }, status: "failed" });
  if (failedReverseIds.length) {
    const wrong = await BillkoInvoice.find({ reverseEntryId: { $in: failedReverseIds } }, { kind: 1, orderId: 1, invoiceNumber: 1, createdAt: 1, reverseEntryId: 1 }).lean();
    for (const w of wrong) {
      exceptions.push({ code: "DOCUMENT_FOR_DECLINED_REFUND", documentType: `billko_invoice:${w.kind}`, documentId: w._id, documentNumber: w.invoiceNumber || "", module: "", orderId: w.orderId, orderReference: "", issuedAt: w.createdAt || null, ledgerEntryId: w.reverseEntryId });
    }
  }

  /* ---------- 7. P2 and fiscalized penalties appear on a commission eRačun ---------- */
  // A fiscalized row carries the commission invoice in invoiceIds (fiscalizeService).
  const feeRows = await PaymentLedgerEntry.find(
    {
      fiscalizationStatus: "FISCALIZED",
      $or: [{ "refund.processingFeeCents": { $gt: 0 }, "refund.causedBy": "organizer" }, { transactionType: "reservation_cancel_penalty" }],
    },
    { module: 1, orderId: 1, invoiceIds: 1, transactionType: 1, capturedAt: 1, refund: 1 },
  ).lean();
  if (feeRows.length) {
    const commissionIds = new Set(
      (await BillkoInvoice.distinct("_id", { kind: "commission", _id: { $in: feeRows.flatMap((f) => f.invoiceIds || []) } })).map(String),
    );
    for (const f of feeRows) {
      if ((f.invoiceIds || []).some((id) => commissionIds.has(String(id)))) continue;
      exceptions.push({
        code: "FEE_NOT_ON_COMMISSION_INVOICE",
        documentType: f.transactionType === "reservation_cancel_penalty" ? "reservation_cancel_penalty" : "refund_processing_fee",
        documentNumber: f.refund?.number || "",
        module: f.module,
        orderId: f.orderId,
        orderReference: "",
        issuedAt: f.capturedAt || null,
        ledgerEntryId: f._id,
      });
    }
  }

  const countOf = (code, expected = false) => exceptions.filter((e) => e.code === code && Boolean(e.expected) === expected).length;
  const summary = {
    refundsChecked: reverses.length,
    confirmationsWithoutPdf: countOf("CONFIRMATION_WITHOUT_PDF"),
    confirmationEmailsBounced: countOf("CONFIRMATION_EMAIL_BOUNCED"),
    refundsWithoutDocument: countOf("REFUND_WITHOUT_DOCUMENT"),
    refundsWithoutEmail: countOf("REFUND_WITHOUT_EMAIL"),
    refundEmailsBounced: countOf("REFUND_EMAIL_BOUNCED"),
    serviceFeeStornos: countOf("SERVICE_FEE_STORNO"),
    cancelFeeInvoicesMissing: countOf("CANCEL_FEE_INVOICE_MISSING"),
    documentsForDeclinedRefunds: countOf("DOCUMENT_FOR_DECLINED_REFUND"),
    feesNotOnCommissionInvoice: countOf("FEE_NOT_ON_COMMISSION_INVOICE"),
    expectedLaterPhase: exceptions.filter((e) => e.expected).length,
    confirmationsChecked: confirmations.length,
    invoicesChecked: invoices.length,
    capturesChecked: capturedRows.length,
    documentsWithoutCapture: exceptions.filter((e) => e.code === "DOCUMENT_WITHOUT_CAPTURE").length,
    capturesWithoutDocument: exceptions.filter((e) => e.code === "CAPTURE_WITHOUT_DOCUMENT").length,
  };

  // Real exceptions first, so the stored (truncated) list keeps them.
  exceptions.sort((a, b) => Number(Boolean(a.expected)) - Number(Boolean(b.expected)));
  const report = await DocumentReconciliationReport.create({
    runAt: now,
    trigger,
    // Items held back by a switched-off Billko flag are listed but do not fail the run.
    ok: exceptions.every((e) => e.expected),
    summary,
    exceptions: exceptions.slice(0, MAX_EXCEPTIONS_STORED),
    truncated: exceptions.length > MAX_EXCEPTIONS_STORED,
  });

  if (exceptions.length) {
    console.warn(
      `[document-reconciliation] ${summary.documentsWithoutCapture} document(s) without a captured payment, ` +
        `${summary.capturesWithoutDocument} captured payment(s) without a document, ` +
        `${summary.refundsWithoutDocument} refund(s) without a document, ${summary.refundsWithoutEmail} without the refund email, ` +
        `${summary.expectedLaterPhase} held by a Billko flag — report ${report._id}`,
    );
  } else {
    console.log("[document-reconciliation] no exceptions");
  }
  return report.toObject();
};

const getLatestReport = () => DocumentReconciliationReport.findOne().sort({ runAt: -1 }).lean();

module.exports = { runDocumentReconciliation, getLatestReport };
