/**
 * Refund decision email, "Odluka o povratu sredstava" (Monri v1.9 §6.6;
 * plan 02-refunds §2.5). Exactly once per reverse row: refund.emailSentAt is
 * claimed atomically before sending and released again if Mailgun fails, so a
 * retried Monri call never sends a second email.
 *
 * Phase 2 sends no attachments: the attachment blocks (ticket storno, cancel
 * fee invoice) are always removed until phase 5 issues those documents.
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
  // As the three previews show: the service refund is what goes back (card + voucher);
  // a withheld service fee / cancel fee is listed beside it, not inside it.
  const total = Number(a.guestGetsCents || 0) + voucherCents;
  const serviceRefund = total;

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
    REFUND_METHOD: refundMethodLabel({ original, cardCents: Number(a.cardCents || 0), voucherCents, copy }),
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
    APP_DEEPLINK: buildConfirmationOpenUrl(ctx.confirmation?.confirmationNumber || ""),
    LOGO_SRC: resolveLogoSrc({ forEmail: true }),
    PLEIS_LEGAL_NAME: process.env.PLEIS_LEGAL_NAME || "Utopia Technologies d.o.o.",
    PLEIS_WEB: String(resolvePleisWeb() || "").replace(/^https?:\/\//, "").replace(/\/$/, ""),
    SUPPORT_EMAIL: resolvePleisSupportEmail(),
  };

  let html = template();
  if (!terms) html = stripDataBlock(html, "cancellation_terms");
  if (!withheldCents) html = stripDataBlock(html, "withheld");
  if (!voucherCents) html = stripDataBlock(html, "voucher_return");
  html = stripDataBlock(html, "attachments"); // phase 5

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
    OPEN_IN_APP: r.openInApp,
    FOOTER_HTML: r.footerHtml,
  });
  html = fillEscapedTokens(html, tokens);
  return { html, subject: r.subject(tokens.REFUND_ID), locale, tokens };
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
    const { html, subject } = buildRefundEmailView({ attempt, reverse, original, ctx });
    const { sendEmailViaMailgun } = require("../../../helperUtils/emailUtil");
    const inline = [];
    const logo = logoInlineAttachment();
    if (logo && String(resolveLogoSrc({ forEmail: true })).startsWith("cid:")) inline.push(logo);
    const result = await sendEmailViaMailgun(to, subject, html, {
      fromEmail: resolveMailFrom(),
      replyTo: resolvePleisSupportEmail(),
      attachments: [],
      inline,
      variables: { refundNumber: reverse.refund?.number || "" },
    });
    if (!result?.success) throw new Error(result?.message || "mailgun_send_failed");
    return { sent: true, to };
  } catch (err) {
    // Release the claim so the resend action (phase 4) can try again.
    await PaymentLedgerEntry.updateOne({ _id: reverse._id }, { $set: { "refund.emailSentAt": null } });
    return { sent: false, error: err.message };
  }
}

module.exports = { buildRefundEmailView, sendRefundEmail };
