/**
 * Refund decision email, "Odluka o povratu sredstava" (Monri v1.9 §6.6;
 * plan 02-refunds §2.5). Exactly once per reverse row: refund.emailSentAt is
 * claimed atomically before sending and released again if Mailgun fails, so a
 * retried Monri call never sends a second email.
 *
 * Phase 5: the Billko document of the refund (ticket storno / correction, cancel
 * fee invoice, subscription refund invoice; fiscalDocuments/jobs/refundDocuments.js)
 * is attached as a PDF and named in the "Attached documents" block. Without one
 * the block is removed.
 */
const fs = require("fs");
const path = require("path");
const PaymentLedgerEntry = require("../ledger/PaymentLedgerEntry.model");
const { getCopy, resolveLocale } = require("../../fiscalDocuments/locales");
const moment = require("moment-timezone");
const { fillRawTokens, fillEscapedTokens } = require("../../fiscalDocuments/shared/html");
const { stripDataBlock } = require("../../fiscalDocuments/confirmation/htmlRenderer");
const { logoInlineAttachment, resolveLogoSrc } = require("../../fiscalDocuments/shared/logo");
const { buildConfirmationOpenUrl } = require("../../fiscalDocuments/api/openAppRedirect");
const { resolvePleisWeb, resolvePleisSupportEmail, resolveMailFrom } = require("../../../config/CONSTANTS");
const { REASONS } = require("./reasonCodes");

const TEMPLATE = path.join(__dirname, "../../fiscalDocuments/templates/refund-decision-email.html");
let templateCache = null;
const template = () => (templateCache ??= fs.readFileSync(TEMPLATE, "utf8"));

const money = (cents) => (Number(cents || 0) / 100).toFixed(2);

function refundMethodLabel({ original, cardCents, voucherCents, copy }) {
  const parts = [];
  if (cardCents > 0) {
    const brand = original.cardBrand || "";
    const last4 = original.cardLast4 ? `•••• ${original.cardLast4}` : "";
    const wallet = original.paymentMethod === "applePay" ? "Apple Pay" : original.paymentMethod === "googlePay" ? "Google Pay" : "";
    parts.push([wallet || brand || copy.card, wallet ? "" : last4].filter(Boolean).join(" ") || copy.card);
  }
  if (voucherCents > 0) parts.push(copy.refundEmail.voucherMethod);
  return parts.join(" + ");
}

/**
 * The view of one approved refund. `ctx` carries what the side effects found:
 * { confirmation, organizerLegalName, voucherCode, voucherReturnedCents, orderReference, customer }.
 */
function buildRefundEmailView({ attempt, reverse, original, ctx }) {
  const locale = resolveLocale(ctx.confirmation?.locale || ctx.customer?.language);
  const copy = getCopy(locale);
  const r = copy.refundEmail;
  const a = attempt.amounts || {};
  const voucherCents = Number(ctx.voucherReturnedCents ?? a.voucherReleasedCents ?? 0);
  // The total is what Monri returns to the card. The voucher part of a voucher order goes
  // back to the voucher and is its own row, not added to the total (RF-2026-000021: card
  // 40.00 + voucher 120.00 showed a total of 160.00). With no card part (voucher only)
  // the voucher amount is the total. A withheld service / cancel fee is listed beside it.
  const cardCents = Number(a.guestGetsCents || 0);
  const total = cardCents > 0 ? cardCents : voucherCents;
  const serviceRefund = cardCents;

  let withheldCents = 0;
  let withheldLabel = "";
  if (attempt.causedBy === "guest" && Number(a.guestRetainedCents) > 0) {
    withheldCents = Number(a.guestRetainedCents);
    withheldLabel = r.withheldCancelFee;
  } else if (original.module === "TICKETING" && Number(original.serviceFeeCents) > 0) {
    withheldCents = Number(original.serviceFeeCents);
    withheldLabel = r.withheldServiceFee;
  }

  const reason = REASONS[attempt.reasonCode] || {};
  const terms =
    attempt.reasonCode === "reservation_cancelled_in_window"
      ? r.termsGuest
      : attempt.reasonCode === "reservation_cancelled_by_organizer"
        ? r.termsOrganizer
        : "";

  const tokens = {
    REFUND_ID: reverse.refund?.number || attempt.refundNumber || "",
    CURRENCY: original.currency || "EUR",
    REFUND_TOTAL: money(total),
    REFUND_METHOD: refundMethodLabel({ original, cardCents, voucherCents: cardCents > 0 ? 0 : voucherCents, copy }),
    APPROVED_AT: moment(attempt.approvedAt || new Date())
      .tz("Europe/Zagreb")
      .format(locale === "hr" ? "DD.MM.YYYY. HH:mm" : "DD/MM/YYYY HH:mm"),
    ORDER_REFERENCE: ctx.orderReference || ctx.confirmation?.orderReference || String(original.orderId),
    REFUND_REASON: (locale === "hr" ? reason.hr : reason.en) || attempt.reasonCode,
    CANCELLATION_TERMS: terms,
    ORGANIZER_LEGAL_NAME: ctx.organizerLegalName || "",
    ORIGINAL_AMOUNT: money(Number(original.capturedCents ?? original.amountCents ?? 0) + Number(original.voucherAppliedCents || 0)),
    SERVICE_REFUND_AMOUNT: money(serviceRefund),
    WITHHELD_LABEL: withheldLabel,
    WITHHELD_AMOUNT: money(withheldCents),
    VOUCHER_CODE: ctx.voucherCode || "",
    VOUCHER_RETURN_AMOUNT: money(voucherCents),
    CUSTOMER_FIRST_NAME: (ctx.confirmation?.customerName || ctx.customer?.firstName || "").split(" ")[0] || "",
    // Lands on the refunded transaction (openAppRedirect resolves RF-…; tickets have no PC confirmation).
    APP_DEEPLINK: buildConfirmationOpenUrl(reverse.refund?.number || attempt.refundNumber || ctx.confirmation?.confirmationNumber || ""),
    LOGO_SRC: resolveLogoSrc({ forEmail: true }),
    PLEIS_LEGAL_NAME: process.env.PLEIS_LEGAL_NAME || "Utopia Technologies d.o.o.",
    PLEIS_WEB: String(resolvePleisWeb() || "").replace(/^https?:\/\//, "").replace(/\/$/, ""),
    SUPPORT_EMAIL: resolvePleisSupportEmail(),
  };

  // Billko documents of this refund (phase 5), attached when fiscalized.
  const docs = attachableDocuments(ctx.documents);
  const ticketDoc = docs.find((d) => d.kind === "ticket_storno" || d.kind === "ticket_correction");
  const cancelFeeDoc = docs.find((d) => d.kind === "cancel_fee");
  const invoiceDoc = docs.find((d) => d.kind === "subscription_refund");
  const cancelledNumber = (d) => ctx.originalInvoiceNumbers?.[String(d?.cancelsInvoiceId || "")] || "";
  const feeCents = cancelFeeDoc ? Math.round(Number(cancelFeeDoc.amount || 0) * 100) : 0;
  const feeBase = Math.round(feeCents / 1.25);
  Object.assign(tokens, {
    STORNO_INVOICE_NUMBER: ticketDoc?.invoiceNumber || "",
    ORIGINAL_INVOICE_NUMBER: cancelledNumber(ticketDoc || invoiceDoc),
    CANCEL_FEE_INVOICE_NUMBER: cancelFeeDoc?.invoiceNumber || "",
    CANCEL_FEE_AMOUNT: money(feeCents),
    CANCEL_FEE_BASE: money(feeBase),
    CANCEL_FEE_VAT: money(feeCents - feeBase),
    REFUND_INVOICE_NUMBER: invoiceDoc?.invoiceNumber || "",
  });

  let html = template();
  if (!terms) html = stripDataBlock(html, "cancellation_terms");
  if (!withheldCents) html = stripDataBlock(html, "withheld");
  if (!voucherCents) html = stripDataBlock(html, "voucher_return");
  if (!cardCents) {
    html = stripDataBlock(html, "service_refund");
    html = stripDataBlock(html, "bank_note");
  }
  if (!docs.length) html = stripDataBlock(html, "attachments");
  if (!ticketDoc) html = stripDataBlock(html, "att_ticket_storno");
  if (!cancelFeeDoc) html = stripDataBlock(html, "att_cancel_fee");
  if (!invoiceDoc) html = stripDataBlock(html, "att_invoice");

  // Copy first (it holds tokens of its own), then the escaped values.
  html = fillRawTokens(html, {
    HTML_LANG: copy.htmlLang,
    DOC_TITLE: r.docTitle,
    EMAIL_PREHEADER: r.preheader,
    GREETING: r.greeting,
    SUBTITLE: r.subtitle,
    LBL_TOTAL: r.total,
    LBL_APPROVED: r.approved,
    LBL_REFUND_ID: r.refundId,
    LBL_ORDER: r.order,
    LBL_REASON: r.reason,
    LBL_TERMS: r.terms,
    LBL_PROVIDER: r.provider,
    LBL_BREAKDOWN: r.breakdown,
    LBL_ORIGINAL: r.original,
    LBL_SERVICE_REFUND: r.serviceRefund,
    LBL_VOUCHER_RETURN: r.voucherReturn,
    BANK_NOTE: r.bankNote,
    LBL_ATTACHMENTS: r.attachments,
    ATT_TICKET_TITLE: ticketDoc?.kind === "ticket_correction" ? r.attTicketCorrection : r.attTicketStorno,
    ATT_TICKET_TEXT: ticketDoc?.kind === "ticket_correction" ? r.attTicketCorrectionText : r.attTicketText,
    ATT_CANCEL_FEE_TITLE: r.attCancelFee,
    ATT_CANCEL_FEE_TEXT: r.attCancelFeeText,
    ATT_INVOICE_TITLE: invoiceDoc?.invoiceRole === "correction" ? r.attSubscriptionCorrection : r.attSubscriptionStorno,
    ATT_INVOICE_TEXT: r.attInvoiceText,
    OPEN_IN_APP: r.openInApp,
    FOOTER_HTML: r.footerHtml,
  });
  html = fillEscapedTokens(html, tokens);
  return { html, subject: r.subject(tokens.REFUND_ID), locale, tokens };
}

/** Fiscalized Billko documents only: one without a fiscal number is an incident (§11.7), not an attachment. */
function attachableDocuments(documents) {
  return (documents || []).filter((d) => d && d.invoiceNumber && ["fiscalized", "refunded"].includes(d.status));
}

/** The Billko documents of a reverse row and the numbers of the invoices they cancel. */
async function loadRefundDocuments(reverseEntryId) {
  const { refundDocumentsOf } = require("../../fiscalDocuments/jobs/refundDocuments");
  const documents = await refundDocumentsOf(reverseEntryId);
  const ids = documents.map((d) => d.cancelsInvoiceId).filter(Boolean);
  const originalInvoiceNumbers = {};
  if (ids.length) {
    const BillkoInvoice = require("../../fiscalDocuments/models/BillkoInvoice.model");
    for (const o of await BillkoInvoice.find({ _id: { $in: ids } }).select("invoiceNumber").lean()) {
      originalInvoiceNumbers[String(o._id)] = o.invoiceNumber || "";
    }
  }
  return { documents, originalInvoiceNumbers };
}

/** PDF attachments of the refund's Billko documents, in the guest's language. */
async function documentAttachments(documents, locale) {
  const { fetchInvoicePdf, buildInvoicePdfAttachment } = require("../../fiscalDocuments/invoice/pdf");
  const out = [];
  for (const doc of attachableDocuments(documents)) {
    const pdf = await fetchInvoicePdf(doc, { locale });
    out.push(buildInvoicePdfAttachment({ buffer: pdf.buffer, fileName: pdf.fileName, invoiceNumber: doc.invoiceNumber }));
  }
  return out;
}

/**
 * Send the email for one approved refund. Returns { sent, skipped?, error? }.
 */
async function sendRefundEmail({ attempt, original, ctx }) {
  const to = ctx.confirmation?.customerEmail || ctx.customer?.email;
  if (!to) return { sent: false, skipped: "no_recipient" };

  // Claim: one email per reverse row.
  const reverse = await PaymentLedgerEntry.findOneAndUpdate(
    { _id: attempt.reverseEntryId, status: "completed", "refund.emailSentAt": { $in: [null] } },
    { $set: { "refund.emailSentAt": new Date() } },
    { new: true },
  ).lean();
  if (!reverse) return { sent: false, skipped: "already_sent" };

  try {
    const docCtx = { ...ctx, ...(await loadRefundDocuments(reverse._id)) };
    const { html, subject, locale } = buildRefundEmailView({ attempt, reverse, original, ctx: docCtx });
    const attachments = await documentAttachments(docCtx.documents, locale);
    const messageId = await deliver({ to, html, subject, refundNumber: reverse.refund?.number, attachments });
    await PaymentLedgerEntry.updateOne(
      { _id: reverse._id },
      { $set: { "refund.emailTo": to, "refund.emailMessageId": messageId, "refund.emailDeliveryStatus": "sent" } },
    );
    return { sent: true, to, messageId, attachments: attachments.map((a) => a.filename) };
  } catch (err) {
    // Release the claim so the resend action (phase 4) can try again.
    await PaymentLedgerEntry.updateOne({ _id: reverse._id }, { $set: { "refund.emailSentAt": null } });
    return { sent: false, error: err.message };
  }
}

function mailgunMessageId(result) {
  const id = result?.data?.id || result?.data?.messageId || null;
  return id ? String(id).trim().replace(/^<|>$/g, "") : null;
}

async function deliver({ to, html, subject, refundNumber, attachments = [] }) {
  const { sendEmailViaMailgun } = require("../../../helperUtils/emailUtil");
  const inline = [];
  const logo = logoInlineAttachment();
  if (logo && String(resolveLogoSrc({ forEmail: true })).startsWith("cid:")) inline.push(logo);
  const result = await sendEmailViaMailgun(to, subject, html, {
    fromEmail: resolveMailFrom(),
    replyTo: resolvePleisSupportEmail(),
    attachments,
    inline,
    variables: { refundNumber: refundNumber || "" },
  });
  if (!result?.success) throw new Error(result?.message || result?.error?.message || "mailgun_send_failed");
  return mailgunMessageId(result);
}

const RESEND_COOLDOWN_MS = 60 * 1000;

/**
 * Explicit resend of the refund email of one reverse row, from the admin panel
 * or the app (Monri v1.9 §6.6, Billko §8.6). Logged on the reverse row and in
 * the document audit log. refund.emailSentAt keeps the first send; when the
 * first send never went out, this is the first send.
 */
async function resendRefundEmail(reverseEntryId, { actorId = null, actorRole = null, channel = null } = {}) {
  const RefundAttempt = require("./RefundAttempt.model");
  const reverse = await PaymentLedgerEntry.findById(reverseEntryId).lean();
  if (!reverse?.refund || reverse.status !== "completed") {
    throw Object.assign(new Error("refund_not_found"), { statusCode: 404 });
  }
  if (reverse.refund.channel === "chargeback") {
    throw Object.assign(new Error("chargeback_has_no_refund_email"), { statusCode: 400 });
  }
  const last = (reverse.refund.emailResends || []).filter((r) => r.ok).slice(-1)[0];
  if (last && Date.now() - new Date(last.at).getTime() < RESEND_COOLDOWN_MS) {
    throw Object.assign(new Error("resend_too_soon"), { statusCode: 429 });
  }
  const attempt = await RefundAttempt.findOne({ reverseEntryId: reverse._id, status: "approved" }).lean();
  const original = attempt ? await PaymentLedgerEntry.findById(attempt.originalEntryId).lean() : null;
  if (!attempt || !original) throw Object.assign(new Error("refund_attempt_not_found"), { statusCode: 404 });

  const { emailContext } = require("./refundSideEffects");
  const ctx = await emailContext(attempt, original, attempt.sideEffects?.record || null);

  if (!reverse.refund.emailSentAt) {
    // The first send carries the refund's Billko document (cancel fee invoice, ticket
    // storno; Billko v3.5 §8.6, §9.7). One that failed is issued first, through the
    // side effects, which then send the email with it; never without it.
    if (!attempt.sideEffects?.billko && attempt.channel !== "offapp" && attempt.channel !== "chargeback") {
      const { runSideEffects } = require("./refundSideEffects");
      const se = await runSideEffects(attempt._id);
      if (!se?.billko) {
        const entry = { at: new Date(), actorId, actorRole, channel, to: null, messageId: null, deliveryStatus: null, ok: false, error: "refund_document_pending" };
        await PaymentLedgerEntry.updateOne({ _id: reverse._id }, { $push: { "refund.emailResends": entry } });
        throw Object.assign(new Error("refund_document_pending"), { statusCode: 409 });
      }
      if (se.email?.sent) {
        const entry = { at: new Date(), actorId, actorRole, channel, to: se.email.to || null, messageId: se.email.messageId || null, deliveryStatus: "sent", ok: true, error: null };
        await PaymentLedgerEntry.updateOne({ _id: reverse._id }, { $push: { "refund.emailResends": entry } });
        return { firstSend: true, resend: entry };
      }
    }
    const res = await sendRefundEmail({ attempt, original, ctx });
    const entry = { at: new Date(), actorId, actorRole, channel, to: res.to || null, messageId: res.messageId || null, deliveryStatus: res.sent ? "sent" : null, ok: Boolean(res.sent), error: res.error || res.skipped || null };
    await PaymentLedgerEntry.updateOne({ _id: reverse._id }, { $push: { "refund.emailResends": entry } });
    return { firstSend: true, resend: entry };
  }

  const to = reverse.refund.emailTo || ctx.confirmation?.customerEmail || ctx.customer?.email;
  const entry = { at: new Date(), actorId, actorRole, channel, to: to || null, messageId: null, deliveryStatus: null, ok: false, error: null };
  try {
    if (!to) throw new Error("no_recipient");
    const docCtx = { ...ctx, ...(await loadRefundDocuments(reverse._id)) };
    const { html, subject, locale } = buildRefundEmailView({ attempt, reverse, original, ctx: docCtx });
    const attachments = await documentAttachments(docCtx.documents, locale);
    entry.messageId = await deliver({ to, html, subject, refundNumber: reverse.refund.number, attachments });
    entry.ok = true;
    entry.deliveryStatus = "sent";
  } catch (err) {
    entry.error = err.message;
  }
  await PaymentLedgerEntry.updateOne({ _id: reverse._id }, { $push: { "refund.emailResends": entry } });
  return { firstSend: false, resend: entry };
}

module.exports = { buildRefundEmailView, sendRefundEmail, resendRefundEmail, mailgunMessageId, loadRefundDocuments, documentAttachments };
