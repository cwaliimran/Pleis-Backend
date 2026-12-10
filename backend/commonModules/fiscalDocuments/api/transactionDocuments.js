/**
 * Documents of one transaction, resends and the bulk ZIP (phase 4).
 *
 *   GET  …/fiscal-documents/by-transaction/:entryId       every document of the
 *        transaction and its linked rows: payment confirmation, cancellation
 *        confirmation(s), invoices, refund emails sent (Billko v3.5 §10.3; #5, #64)
 *   POST …/fiscal-documents/confirmations/:number/resend   (#36 admin, #72 app)
 *   POST …/fiscal-documents/refunds/:reverseEntryId/resend (Monri v1.9 §6.6)
 *   POST …/fiscal-documents/zip  { entryIds, filters }     (P14 #6) admin / organizer
 *   GET  …/fiscal-documents/reconciliation                 latest daily reports (admin)
 *   POST …/fiscal-documents/reconciliation/run             (admin)
 *
 * The same router is mounted under /admin, /organizer and /app. Who sees what:
 *   admin      everything, including service-fee and cancel-fee invoices
 *   organizer  transactions of their organizations; never service-fee or
 *              cancel-fee invoices (Billko §10.3, #8)
 *   guest      their own transactions; their own invoices, never B2B bills
 * Every view, download, ZIP and resend writes a DocumentAuditLog entry.
 */
const mongoose = require("mongoose");
const PaymentConfirmation = require("../models/PaymentConfirmation.model");
const BillkoInvoice = require("../models/BillkoInvoice.model");
const DocumentAuditLog = require("../models/DocumentAuditLog.model");
const PaymentLedgerEntry = require("../../paymentsIntegrations/ledger/PaymentLedgerEntry.model");
const { canViewInvoice, ORGANIZER_HIDDEN_KINDS } = require("./access");
const { sendResponse } = require("../../../helperUtils/responseUtil");

const PURCHASE_TYPES = ["ordering_purchase", "reservation_purchase", "ticketing_purchase", "subscription_payment"];
const MAX_ZIP_ENTRIES = 50;

const INVOICE_LABEL = {
  tickets: "Ticket invoice",
  service_fee: "Service fee invoice",
  menu_items: "Invoice",
  reservation: "Invoice",
  subscription: "Subscription invoice",
  commission: "Commission eRačun",
  refund_storno: "Storno invoice",
  ticket_storno: "Ticket invoice storno",
  ticket_correction: "Ticket invoice correction",
  cancel_fee: "Cancel fee invoice",
  subscription_refund: "Subscription refund invoice",
};

function channelOf(req) {
  const base = String(req.baseUrl || "");
  if (base.includes("/admin")) return "admin";
  if (base.includes("/organizer")) return "organizer";
  return "app";
}

function roleOf(req) {
  const type = req.user?.userType;
  if (type === "admin") return "admin";
  if (type === "organizer") return req.user?.originalUserId ? "manager" : "organizer";
  return "user";
}

async function logDocumentAction(req, fields) {
  await DocumentAuditLog.create({
    actorId: req.user?.originalUserId || req.user?._id || null,
    actorRole: roleOf(req),
    channel: channelOf(req),
    ...fields,
  });
}

function httpError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

/** Ledger row by id; the app may also pass an order id (its Wallet rows are per order). */
async function findEntry(id) {
  if (!mongoose.Types.ObjectId.isValid(String(id))) return null;
  const _id = new mongoose.Types.ObjectId(String(id));
  return (
    (await PaymentLedgerEntry.findById(_id).lean()) ||
    (await PaymentLedgerEntry.findOne({ orderId: _id, transactionType: { $in: PURCHASE_TYPES } })
      .sort({ capturedAt: 1 })
      .lean())
  );
}

async function canAccessEntry(req, entry) {
  const role = roleOf(req);
  if (role === "admin") return true;
  if (role === "organizer" || role === "manager") {
    const { resolveTransactionScope } = require("../../paymentsIntegrations/ledger/transactionList/transactionScope");
    const scope = await resolveTransactionScope(req);
    const orgs = (scope.organizations || []).map(String);
    if (entry.organization && orgs.includes(String(entry.organization))) return true;
    return (
      !scope.isManager &&
      entry.module === "SUBSCRIPTION" &&
      String(entry.companyOrganizer) === String(scope.companyOrganizer)
    );
  }
  return Boolean(entry.user) && String(entry.user) === String(req.user?._id);
}

const euros = (cents) => Math.round(Number(cents || 0)) / 100;

function confirmationDoc(c, { canResend }) {
  const isCancellation = Boolean(c.cancelsConfirmationId);
  return {
    type: isCancellation ? "cancellation_confirmation" : "payment_confirmation",
    label: isCancellation ? "Cancellation confirmation" : "Payment confirmation",
    number: c.confirmationNumber,
    id: String(c._id),
    status: c.status,
    issuedAt: c.issuedAt,
    amount: euros(c.amountCents),
    currency: c.currency || "EUR",
    refundNumber: c.refundNumber || null,
    reverseEntryId: c.reverseEntryId ? String(c.reverseEntryId) : null,
    available: Boolean(c.pdfFileUrl || c.pdfStorageKey || c.documentHash),
    path: `fiscal-documents/confirmations/${encodeURIComponent(c.confirmationNumber)}`,
    // Cancellations are never emailed (Monri v1.9 §6.6).
    email: isCancellation
      ? null
      : {
          to: c.customerEmail,
          sentAt: c.emailSentAt,
          deliveryStatus: c.deliveryStatus || "pending",
          resends: (c.resends || []).map((r) => ({ at: r.at, channel: r.channel, ok: r.ok, deliveryStatus: r.deliveryStatus || null, error: r.error || null })),
        },
    canResend: !isCancellation && canResend,
    resendPath: isCancellation ? null : `fiscal-documents/confirmations/${encodeURIComponent(c.confirmationNumber)}/resend`,
  };
}

function invoiceDoc(inv) {
  return {
    type: "invoice",
    kind: inv.kind,
    label: INVOICE_LABEL[inv.kind] || "Invoice",
    number: inv.invoiceNumber || null,
    id: String(inv._id),
    status: inv.status,
    issuedAt: inv.createdAt,
    amount: Number(inv.amount || 0),
    currency: inv.currency || "EUR",
    // Billko returns the PDF only once the invoice is fiscalized (§10.1).
    available: inv.status === "fiscalized" || inv.status === "refunded",
    path: `fiscal-documents/invoices/${inv._id}`,
    canResend: false,
  };
}

/**
 * Everything attached to one transaction, for the drawer / app detail.
 * Returns { entry, original, documents, refunds } or throws 404 / 403.
 */
async function listTransactionDocuments(req, entryId) {
  const entry = await findEntry(entryId);
  if (!entry) throw httpError("transaction_not_found", 404);
  const original =
    entry.refund && entry.linkedEntryId ? (await PaymentLedgerEntry.findById(entry.linkedEntryId).lean()) || entry : entry;
  if (!(await canAccessEntry(req, original))) throw httpError("transaction_not_found", 404);

  const role = roleOf(req);
  const channel = channelOf(req);
  const canResend = channel === "admin" ? role === "admin" : channel === "app";

  const [confirmations, invoices, reverses] = await Promise.all([
    original.orderId
      ? PaymentConfirmation.find({ orderId: original.orderId, module: original.module }).sort({ issuedAt: 1 }).lean()
      : [],
    original.orderId ? BillkoInvoice.find({ orderId: original.orderId }).sort({ createdAt: 1 }).lean() : [],
    PaymentLedgerEntry.find({ linkedEntryId: original._id, refund: { $exists: true } }).sort({ createdAt: 1 }).lean(),
  ]);

  const documents = [];
  for (const c of confirmations) documents.push(confirmationDoc(c, { canResend }));
  for (const inv of invoices) {
    // Entry access is already checked; organizers never see service-fee / cancel-fee invoices.
    if ((role === "organizer" || role === "manager") && ORGANIZER_HIDDEN_KINDS.has(inv.kind)) continue;
    if (role === "user" && !canViewInvoice(req.user, inv)) continue;
    documents.push(invoiceDoc(inv));
  }

  const RefundAttempt = require("../../paymentsIntegrations/refunds/RefundAttempt.model");
  const attempts = await RefundAttempt.find({ reverseEntryId: { $in: reverses.map((r) => r._id) } })
    .select("reverseEntryId amounts reasonCode causedBy channel approvedAt mode")
    .lean();
  const attemptByReverse = new Map(attempts.map((a) => [String(a.reverseEntryId), a]));

  const refunds = [];
  for (const r of reverses) {
    const a = attemptByReverse.get(String(r._id))?.amounts || {};
    const refundedCents = Number(a.guestGetsCents || 0) + Number(a.voucherReleasedCents || 0);
    refunds.push({
      reverseEntryId: String(r._id),
      refundNumber: r.refund.number || null,
      status: r.status,
      channel: r.refund.channel,
      reasonCode: r.refund.reasonCode,
      causedBy: r.refund.causedBy || null,
      amount: euros(refundedCents || r.refund.baseCents),
      cardAmount: euros(a.cardCents ?? a.guestGetsCents ?? 0),
      voucherAmount: euros(a.voucherReleasedCents || 0),
      cancelFee: euros(r.refund.guestRetainedCents || a.guestRetainedCents || 0),
      at: r.capturedAt || r.createdAt,
      documentStatus: r.documentStatus,
      // Phase 5: the Billko document of this refund (storno / correction / cancel fee).
      billkoKind: r.refund.billkoKind || null,
      billkoInvoiceNumber: r.refund.billkoInvoiceNumber || null,
    });
    if (r.status !== "completed" || r.refund.channel === "chargeback") continue;
    documents.push({
      type: "refund_email",
      label: "Refund email",
      number: r.refund.number || null,
      id: String(r._id),
      reverseEntryId: String(r._id),
      refundNumber: r.refund.number || null,
      status: r.refund.emailSentAt ? "SENT" : "NOT_SENT",
      issuedAt: r.refund.emailSentAt || null,
      email: {
        to: r.refund.emailTo || null,
        sentAt: r.refund.emailSentAt || null,
        deliveryStatus: r.refund.emailDeliveryStatus || (r.refund.emailSentAt ? "sent" : "pending"),
        resends: (r.refund.emailResends || []).map((x) => ({ at: x.at, channel: x.channel, ok: x.ok, deliveryStatus: x.deliveryStatus || null, error: x.error || null })),
      },
      available: false,
      path: null,
      canResend,
      resendPath: `fiscal-documents/refunds/${r._id}/resend`,
    });
  }
  return { entry, original, documents, refunds };
}

const fail = (res, error) =>
  sendResponse({
    res,
    statusCode: error?.statusCode || 500,
    translationKey: error?.statusCode ? error.message : "internal_server_error",
    error: error?.statusCode ? undefined : error?.message,
  });

async function getTransactionDocuments(req, res) {
  try {
    const { original, documents, refunds } = await listTransactionDocuments(req, req.params.entryId);
    return sendResponse({
      res,
      statusCode: 200,
      data: {
        transactionId: String(original._id),
        orderId: original.orderId ? String(original.orderId) : null,
        module: original.module,
        documentStatus: original.documentStatus,
        documents,
        refunds,
      },
    });
  } catch (error) {
    return fail(res, error);
  }
}

async function resendConfirmation(req, res) {
  try {
    const role = roleOf(req);
    const channel = channelOf(req);
    const confirmation = await PaymentConfirmation.findOne({ confirmationNumber: req.params.confirmationNumber })
      .select("customerUserId")
      .lean();
    const owner = confirmation?.customerUserId && String(confirmation.customerUserId) === String(req.user?._id);
    if (!confirmation || !(role === "admin" || (channel === "app" && owner))) throw httpError("not_found", 404);
    const { resendConfirmationEmail } = require("../confirmation/generator");
    const { record, resend } = await resendConfirmationEmail(req.params.confirmationNumber, {
      actorId: req.user?.originalUserId || req.user?._id,
      actorRole: role,
      channel,
    });
    await logDocumentAction(req, {
      action: "resend_confirmation",
      documentType: "payment_confirmation",
      documentId: String(record._id),
      documentNumber: record.confirmationNumber,
      ok: resend.ok,
      error: resend.error || null,
      meta: { to: resend.to, messageId: resend.messageId || null },
    });
    if (!resend.ok) throw httpError("email_send_failed", 502);
    return sendResponse({ res, statusCode: 200, data: { resend } });
  } catch (error) {
    return fail(res, error);
  }
}

async function resendRefund(req, res) {
  try {
    const role = roleOf(req);
    const channel = channelOf(req);
    const reverse = await PaymentLedgerEntry.findById(req.params.reverseEntryId).select("user refund status").lean();
    const owner = reverse?.user && String(reverse.user) === String(req.user?._id);
    if (!reverse?.refund || !(role === "admin" || (channel === "app" && owner))) throw httpError("not_found", 404);
    const { resendRefundEmail } = require("../../paymentsIntegrations/refunds/refundEmail");
    const result = await resendRefundEmail(reverse._id, {
      actorId: req.user?.originalUserId || req.user?._id,
      actorRole: role,
      channel,
    });
    await logDocumentAction(req, {
      action: "resend_refund_email",
      documentType: "refund_email",
      documentId: String(reverse._id),
      documentNumber: reverse.refund.number || null,
      transactionId: String(reverse._id),
      ok: result.resend.ok,
      error: result.resend.error || null,
      meta: { to: result.resend.to, messageId: result.resend.messageId || null, firstSend: result.firstSend },
    });
    if (!result.resend.ok) throw httpError("email_send_failed", 502);
    return sendResponse({ res, statusCode: 200, data: result });
  } catch (error) {
    return fail(res, error);
  }
}

const safeName = (value) => String(value || "").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "document";

/** Bulk download of the documents of the selected rows (P14 #6), admin / organizer. */
async function downloadZip(req, res) {
  try {
    const role = roleOf(req);
    if (role === "user") throw httpError("forbidden", 403);
    const ids = [...new Set((Array.isArray(req.body?.entryIds) ? req.body.entryIds : []).map(String))];
    if (!ids.length) throw httpError("entry_ids_required", 400);
    if (ids.length > MAX_ZIP_ENTRIES) throw httpError("too_many_transactions", 400);

    const { loadConfirmationPdf } = require("./controller");
    const { fetchInvoicePdf } = require("../invoice/pdf");
    const files = [];
    const manifest = [
      `Pleis documents · ${new Date().toISOString()}`,
      `Requested by: ${role} ${req.user?.email || req.user?._id || ""}`,
      `Filters: ${JSON.stringify(req.body?.filters || {})}`,
      `Transactions: ${ids.length}`,
      "",
    ];
    for (const id of ids) {
      let listed;
      try {
        listed = await listTransactionDocuments(req, id);
      } catch (error) {
        manifest.push(`${id}\tskipped: ${error.message}`);
        continue;
      }
      const folder = safeName(listed.original.providerTransactionId || listed.original.confirmationNumber || listed.original._id);
      for (const doc of listed.documents) {
        if (doc.type === "refund_email") continue;
        try {
          let pdf = null;
          if (doc.type === "invoice") {
            const invoice = await BillkoInvoice.findById(doc.id).populate("user", "language").lean();
            pdf = await fetchInvoicePdf(invoice, { locale: invoice?.user?.language });
          } else {
            const record = await PaymentConfirmation.findById(doc.id).lean();
            pdf = await loadConfirmationPdf(record);
          }
          if (!pdf?.buffer) throw new Error(doc.type === "invoice" ? "not_fiscalized_or_unavailable" : "pdf_unavailable");
          files.push({ name: `${folder}/${safeName(doc.number || doc.id)}.pdf`, data: pdf.buffer });
          manifest.push(`${id}\t${doc.label}\t${doc.number || doc.id}\tok`);
        } catch (error) {
          manifest.push(`${id}\t${doc.label}\t${doc.number || doc.id}\tmissing: ${error.message}`);
        }
      }
    }
    files.push({ name: "manifest.txt", data: Buffer.from(manifest.join("\n") + "\n", "utf8") });

    await logDocumentAction(req, {
      action: "zip",
      documentType: "zip",
      meta: { entryIds: ids, files: files.length - 1, filters: req.body?.filters || null },
    });
    const { buildZip } = require("../shared/zip");
    const zip = buildZip(files);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="pleis-documents-${new Date().toISOString().slice(0, 10)}.zip"`);
    return res.send(zip);
  } catch (error) {
    return fail(res, error);
  }
}

async function getReconciliation(req, res) {
  try {
    if (roleOf(req) !== "admin") throw httpError("forbidden", 403);
    const DocumentReconciliationReport = require("../../paymentsIntegrations/ledger/DocumentReconciliationReport.model");
    const limit = Math.min(Number(req.query.limit) || 14, 60);
    const reports = await DocumentReconciliationReport.find().sort({ runAt: -1 }).limit(limit).lean();
    return sendResponse({ res, statusCode: 200, data: { latest: reports[0] || null, history: reports.map(({ exceptions, ...r }) => r) } });
  } catch (error) {
    return fail(res, error);
  }
}

async function runReconciliation(req, res) {
  try {
    if (roleOf(req) !== "admin") throw httpError("forbidden", 403);
    const { runDocumentReconciliation } = require("../../paymentsIntegrations/ledger/documentReconciliationService");
    const report = await runDocumentReconciliation({ trigger: "manual" });
    return sendResponse({ res, statusCode: 200, data: report });
  } catch (error) {
    return fail(res, error);
  }
}

/* ------------------------------------------------ short-lived signed links */
// Billko §10.2, #63, #70: documents open through signed, short-lived links; a raw
// storage URL is never exposed. The app opens the link in the system PDF viewer.
const crypto = require("crypto");
const LINK_TTL_MS = 5 * 60 * 1000;
const linkSecret = () => process.env.DOCUMENT_LINK_SECRET || process.env.JWT_SECRET || "";
const sign = (payload) => crypto.createHmac("sha256", linkSecret()).update(payload).digest("base64url");

function buildSignedToken(fields) {
  const payload = Buffer.from(JSON.stringify({ ...fields, exp: Date.now() + LINK_TTL_MS })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

function readSignedToken(token) {
  const [payload, signature] = String(token || "").split(".");
  if (!payload || !signature || !linkSecret()) return null;
  const expected = sign(payload);
  if (expected.length !== signature.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return data.exp > Date.now() ? data : null;
  } catch {
    return null;
  }
}

/** GET …/fiscal-documents/links/:type/:id  (type confirmation | invoice) → { url, expiresAt } */
async function createSignedLink(req, res) {
  try {
    const { canViewConfirmation } = require("./access");
    const type = req.params.type;
    let doc = null;
    if (type === "confirmation") {
      doc = await PaymentConfirmation.findOne({ confirmationNumber: req.params.id }).lean();
      if (!doc || !canViewConfirmation(req.user, doc)) throw httpError("not_found", 404);
    } else if (type === "invoice" && mongoose.Types.ObjectId.isValid(req.params.id)) {
      doc = await BillkoInvoice.findById(req.params.id).lean();
      if (!doc || !canViewInvoice(req.user, doc)) throw httpError("not_found", 404);
    } else {
      throw httpError("not_found", 404);
    }
    const token = buildSignedToken({ t: type, i: String(req.params.id), u: String(req.user?._id || ""), r: roleOf(req), c: channelOf(req) });
    const proto = String(req.get("x-forwarded-proto") || req.protocol || "https").split(",")[0];
    const url = `${proto}://${req.get("host")}${req.baseUrl}/signed?token=${encodeURIComponent(token)}`;
    return sendResponse({ res, statusCode: 200, data: { url, expiresAt: new Date(Date.now() + LINK_TTL_MS) } });
  } catch (error) {
    return fail(res, error);
  }
}

/** GET …/fiscal-documents/signed?token=…  (no auth header: the token is the permission) */
async function serveSignedDocument(req, res) {
  const data = readSignedToken(req.query.token);
  if (!data) return res.status(410).send("This link has expired. Open the document again from the app.");
  try {
    let pdf = null;
    let audit = null;
    if (data.t === "confirmation") {
      const doc = await PaymentConfirmation.findOne({ confirmationNumber: data.i }).lean();
      if (doc) {
        const { loadConfirmationPdf } = require("./controller");
        pdf = await loadConfirmationPdf(doc);
        audit = { documentType: doc.cancelsConfirmationId ? "cancellation_confirmation" : "payment_confirmation", documentId: String(doc._id), documentNumber: doc.confirmationNumber };
      }
    } else if (data.t === "invoice") {
      const invoice = await BillkoInvoice.findById(data.i).populate("user", "language").lean();
      if (invoice) {
        const { fetchInvoicePdf } = require("../invoice/pdf");
        pdf = await fetchInvoicePdf(invoice, { locale: invoice.user?.language });
        audit = { documentType: `invoice:${invoice.kind}`, documentId: String(invoice._id), documentNumber: invoice.invoiceNumber || null };
      }
    }
    if (!pdf?.buffer) return res.status(404).send("The document is not available yet.");
    DocumentAuditLog.create({ action: "view", actorId: data.u || null, actorRole: data.r || null, channel: data.c || null, ...audit, meta: { signedLink: true } }).catch(() => {});
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${String(pdf.fileName).replace(/"/g, "")}"`);
    res.setHeader("Cache-Control", "private, no-store");
    return res.send(pdf.buffer);
  } catch (error) {
    console.error("[signed-document]", error.message);
    return res.status(500).send("The document could not be loaded.");
  }
}

module.exports = {
  createSignedLink,
  serveSignedDocument,
  buildSignedToken,
  readSignedToken,
  listTransactionDocuments,
  logDocumentAction,
  getTransactionDocuments,
  resendConfirmation,
  resendRefund,
  downloadZip,
  getReconciliation,
  runReconciliation,
};
