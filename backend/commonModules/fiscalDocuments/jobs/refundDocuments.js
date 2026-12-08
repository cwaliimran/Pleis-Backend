/**
 * Billko documents of an approved refund (Billko v3.5 §4.5, §9.5, §9.7, §12, §13.2;
 * plan 05-billko §2.1–§2.3). Run once per refund attempt from the refund side
 * effects, after Monri approved; nothing is issued for a declined refund.
 *
 *   TICKETING      whole ticket invoice refunded → POST /invoices/refund (organizer key)  kind ticket_storno
 *                  some tickets                   → create-invoice, transactionType 1,
 *  referent pair of the ticket invoice,  kind ticket_correction
 *   TICKETING      one line per refunded ticket at its price
 *                  the service fee invoice is never touched.
 *   RESERVATION    guest cancelled, guest_retained_cents > 0 → cancel fee invoice to the
 *                  guest: PLEIS key, FEE-CANCEL, Tg4, paymentType of the prepayment   kind cancel_fee
 *   SUBSCRIPTION   full → POST /invoices/refund on the subscription invoice (PLEIS key);
 *                  partial → create-invoice transactionType 1                          kind subscription_refund
 *
 * Idempotency (§13.2): every document's orderNumber is the reverse row id. A retry
 * finds the local row, then asks Billko by orderNumber, before it creates anything.
 * The refund endpoint takes no orderNumber, so a full storno is also looked up among
 * the original's Billko documents (transactionType 1 / referent = the original).
 *
 * Gates: a storno / correction / refund invoice needs BILLKO_FISCALIZE_ENABLED and
 * BILLKO_STORNO_ENABLED; the cancel fee invoice (a new sale) BILLKO_FISCALIZE_ENABLED.
 * With a gate off the effect records `skipped` and the refund email goes without
 * the attachment.
 */
const PaymentLedgerEntry = require("../../paymentsIntegrations/ledger/PaymentLedgerEntry.model");
const BillkoInvoice = require("../models/BillkoInvoice.model");
const {
  findInvoicesByOrderNumber,
  refundInvoice,
  isBillkoStornoEnabled,
  isBillkoFiscalizeEnabled,
} = require("../../paymentsIntegrations/billko/billkoClient");
const {
  toGross,
  buildBillingInformation,
  buildCreateInvoicePayload,
  buildPartialRefundInvoicePayload,
  resolveReferentDocumentDT,
  paymentTypeForMethod,
  ProductType,
  InvoiceFormat,
} = require("../../paymentsIntegrations/billko/billkoInvoiceBuilder");
const { PLEIS_REVENUE_TAX_LABEL } = require("../../paymentsIntegrations/billko/taxRateLabels");

const REFUND_KINDS = ["ticket_storno", "ticket_correction", "cancel_fee", "subscription_refund"];
const LIVE_INVOICE = ["created", "fiscalized"];

const cents = (v) => Math.round(Number(v) || 0);
const svc = () => require("./documentService");

function stornoGateOff() {
  if (!isBillkoFiscalizeEnabled()) return "billko_fiscalize_disabled";
  if (!isBillkoStornoEnabled()) return "billko_storno_disabled";
  return null;
}

function summary(doc, extra = {}) {
  return {
    kind: doc.kind,
    billkoInvoiceId: String(doc._id),
    invoiceNumber: doc.invoiceNumber || null,
    status: doc.status,
    ...extra,
  };
}

/** Store the document on the reverse row (§4.5 "store the refund invoice ids and numbers"). */
async function linkToReverse(reverse, doc) {
  await PaymentLedgerEntry.updateOne(
    { _id: reverse._id },
    {
      $set: {
        "refund.billkoInvoiceId": doc._id,
        "refund.billkoInvoiceNumber": doc.invoiceNumber || null,
        "refund.billkoKind": doc.kind,
      },
      $addToSet: { invoiceIds: doc._id },
    },
  );
  // Ticket and subscription refunds have no cancellation confirmation: the Billko
  // document is their document. Reservations are marked by the confirmation.
  if (reverse.module === "TICKETING" || reverse.module === "SUBSCRIPTION") {
    const { markEntryDocumentStatus } = require("../documentStatus");
    await markEntryDocumentStatus(reverse._id, "GENERATED");
  }
}

/**
 * Full storno through POST /invoices/refund, idempotent on the reverse row.
 * The new document is stored as its own BillkoInvoice; the original becomes `refunded`.
 */
async function refundWholeInvoice({ kind, original, reverse, apiKey }) {
  const orderNumber = String(reverse._id);
  const local = await BillkoInvoice.findOne({ orderNumber, kind }).lean();
  if (local?.billkoId) return { doc: local, reused: true };

  const knownIds = new Set((await BillkoInvoice.distinct("billkoId", { orderId: original.orderId })).map(String));
  // The list answers camelCase with transactionType "Sale" / "Refund", the refund keeps
  // the original's orderNumber and carries referentInvoiceId (test host, 8 Dec 2026).
  const isStornoOf = (inv) =>
    inv &&
    String(inv.id || "") !== String(original.billkoId) &&
    !knownIds.has(String(inv.id || "")) &&
    (String(inv.referentInvoiceId || "") === String(original.billkoId) ||
      String(inv.referentDocumentNumber || "") === String(original.invoiceNumber || "")) &&
    (inv.transactionType === "Refund" || Number(inv.transactionType) === 1 || Number(inv.totalRetailPrice ?? 0) < 0);

  // §13.2: look before creating; a crash after Billko answered must not storno twice.
  let remote = null;
  for (const key of [orderNumber, original.orderNumber]) {
    const found = await findInvoicesByOrderNumber(apiKey, key).catch(() => []);
    remote = (found || []).find(isStornoOf) || null;
    if (remote) break;
  }
  if (!remote) {
    try {
      remote = await refundInvoice(apiKey, { invoiceId: original.billkoId, invoiceFormat: InvoiceFormat.A4Paper, fiscalizeInvoice: true });
    } catch (error) {
      svc().failUnrecoverable(error);
    }
  }

  const raw = original.rawResponse || {};
  const payloadLike = {
    products: raw.products,
    billingInformation: raw.billingInformation,
    payment: raw.payment,
    note: `Storno računa ${original.invoiceNumber || ""}`.trim(),
    orderNumber,
  };
  const doc = await BillkoInvoice.findOneAndUpdate(
    { orderNumber, kind },
    {
      $set: {
        kind,
        seller: original.seller,
        orderType: original.orderType,
        orderId: original.orderId,
        orderNumber,
        organization: original.organization,
        companyOrganizer: original.companyOrganizer,
        user: original.user,
        amount: original.amount,
        currency: original.currency || "EUR",
        taxRateLabels: original.taxRateLabels || [],
        invoiceRole: "storno",
        transactionType: 1,
        reverseEntryId: reverse._id,
        cancelsInvoiceId: original._id,
        ...svc().persistInvoiceFields(remote, payloadLike),
      },
    },
    { upsert: true, new: true },
  );
  await BillkoInvoice.updateOne({ _id: original._id }, { $set: { status: "refunded" } });
  return { doc, reused: false };
}

/** Correction (transactionType 1) for some lines, idempotent through ensureInvoice. */
/** Billko's own issue time of the original (the create response has none), stored once. */
async function withIssueTime(original, apiKey) {
  if (original.rawResponse?.dateAndTimeOfIssue || !original.billkoId) return original;
  const { getInvoiceById } = require("../../paymentsIntegrations/billko/billkoClient");
  const remote = await getInvoiceById(apiKey, original.billkoId).catch(() => null);
  const issued = remote?.DateAndTimeOfIssue || remote?.dateAndTimeOfIssue;
  if (!issued) return original;
  await BillkoInvoice.updateOne({ _id: original._id }, { $set: { "rawResponse.dateAndTimeOfIssue": issued } });
  return { ...original, rawResponse: { ...(original.rawResponse || {}), dateAndTimeOfIssue: issued } };
}

async function correctInvoice({ kind, original: originalRow, reverse, apiKey, products, note, uniqueCodePrefix }) {
  const original = await withIssueTime(originalRow, apiKey);
  const raw = original.rawResponse || {};
  if (!original.invoiceNumber) throw new Error("billko_correction_missing_referent");
  if (!raw.billingInformation) throw new Error("billko_correction_missing_billing");
  if (!products.length) throw new Error("billko_correction_no_products");
  const paymentType = raw.payment?.[0]?.paymentType ?? 2;
  const orderNumber = String(reverse._id);
  const payload = buildPartialRefundInvoicePayload({
    orderNumber,
    products,
    paymentType,
    billingInformation: raw.billingInformation,
    referentDocumentNumber: original.invoiceNumber,
    referentDocumentDT: resolveReferentDocumentDT(original),
    note,
  });
  const doc = await svc().ensureInvoice({
    kind,
    seller: original.seller,
    apiKey,
    payload,
    orderType: original.orderType,
    orderId: original.orderId,
    orderNumber,
    organization: original.organization,
    companyOrganizer: original.companyOrganizer,
    user: original.user,
    uniqueCodePrefix,
    extra: { invoiceRole: "correction", transactionType: 1, reverseEntryId: reverse._id, cancelsInvoiceId: original._id },
  });
  return { doc, reused: false };
}

/* ------------------------------------------------------------ tickets */

/** Ticket quantities still on the invoice, after the corrections issued so far. */
async function openTicketQuantities(invoice) {
  const open = new Map();
  for (const p of invoice.rawResponse?.products || []) {
    if (!String(p.uniqueCode || "").startsWith("TCK-")) continue;
    const cur = open.get(p.uniqueCode) || { ...p, quantity: 0 };
    cur.quantity += Number(p.quantity || 0);
    open.set(p.uniqueCode, cur);
  }
  const corrections = await BillkoInvoice.find({ cancelsInvoiceId: invoice._id, kind: "ticket_correction" }).select("rawResponse.products").lean();
  for (const c of corrections) {
    for (const p of c.rawResponse?.products || []) {
      const cur = open.get(p.uniqueCode);
      if (cur) cur.quantity -= Number(p.quantity || 0);
    }
  }
  return { open, corrected: corrections.length > 0 };
}

async function ticketDocument(attempt, reverse) {
  const invoice = await BillkoInvoice.findOne({ orderId: attempt.orderId, kind: "tickets", status: { $in: [...LIVE_INVOICE, "refunded"] } }).lean();
  // Ticket invoices are issued at the first check-in; a ticket refunded before that is
  // simply left off the invoice (documentService.issueTicketingInvoices).
  if (!invoice?.billkoId) return { skipped: "no_ticket_invoice" };
  if (invoice.status === "refunded") {
    const done = await BillkoInvoice.findOne({ reverseEntryId: reverse._id }).lean();
    return done ? summary(done, { reused: true }) : { skipped: "ticket_invoice_already_refunded" };
  }
  const gate = stornoGateOff();
  if (gate) return { skipped: gate, ticketInvoiceId: String(invoice._id) };

  const { TicketingBookings } = require("@TicketingBookingsModel");
  const { getOrganizerSeller } = require("../../paymentsIntegrations/billko/billkoCredentials");
  const seller = await getOrganizerSeller(invoice.companyOrganizer);
  const bookings = await TicketingBookings.find({ order: attempt.orderId, "refund.attemptId": attempt._id }).lean();
  const refunded = new Map(svc().groupTicketLines(bookings).map((l) => [l.uniqueCode, l.quantity]));
  const { open, corrected } = await openTicketQuantities(invoice);

  // Lines of this refund that are on the invoice, at the invoice's own price.
  const lines = [];
  for (const [code, line] of open) {
    const qty = Math.min(line.quantity, refunded.get(code) || 0);
    if (qty > 0) lines.push({ ...line, quantity: qty });
  }
  if (!lines.length) return { skipped: "refunded_tickets_not_on_invoice", ticketInvoiceId: String(invoice._id) };

  const wholeInvoice = !corrected && [...open].every(([code, line]) => (refunded.get(code) || 0) >= line.quantity);
  const result = wholeInvoice
    ? await refundWholeInvoice({ kind: "ticket_storno", original: invoice, reverse, apiKey: seller.apiKey })
    : await correctInvoice({
        kind: "ticket_correction",
        original: invoice,
        reverse,
        apiKey: seller.apiKey,
        products: lines.map((l) => ({
          uniqueCode: l.uniqueCode,
          name: l.name,
          type: ProductType.Ticket,
          quantity: l.quantity,
          unitRetailPrice: toGross(l.unitRetailPrice),
          taxRateLabels: l.taxRateLabels,
          ...(l.note ? { note: l.note } : {}),
        })),
        note: `Ispravak računa ${invoice.invoiceNumber}`,
        uniqueCodePrefix: "TCK-",
      });
  if (!result.doc) return { skipped: "billko_fiscalize_disabled" };
  await linkToReverse(reverse, result.doc);
  return summary(result.doc, { mode: wholeInvoice ? "refund_endpoint" : "correction", reused: result.reused });
}

/* ------------------------------------------------------------ cancel fee */

async function cancelFeeDocument(attempt, reverse, original) {
  const retainedCents = cents(reverse.refund?.guestRetainedCents ?? attempt.amounts?.guestRetainedCents);
  if (attempt.causedBy !== "guest" || !(retainedCents > 0)) return { skipped: "no_cancel_fee" };
  if (!isBillkoFiscalizeEnabled()) return { skipped: "billko_fiscalize_disabled" };

  const { UserReservations } = require("@UserReservationsModel");
  const { UserBillingInformation } = require("../../transactions/UserBillingInformation");
  const { getPleisBillkoApiKey } = require("../../paymentsIntegrations/billko/billkoCredentials");
  const reservation = await UserReservations.findById(attempt.orderId).select("userBillingInformation user bookingId").lean();
  const userId = original.user || reservation?.user || null;
  const [billing, profile] = await Promise.all([
    reservation?.userBillingInformation ? UserBillingInformation.findById(reservation.userBillingInformation).lean() : null,
    svc().profileNameForUser(userId),
  ]);
  // §9.7: the billing data of the reservation checkout; without it, the account profile (recorded).
  const billingSource = billing ? "reservation_checkout" : "account_profile";
  const billingInformation = buildBillingInformation(
    { ...(billing || {}), email: billing?.email || profile.email },
    { firstName: profile.firstName, lastName: profile.lastName, email: profile.email },
  );
  const orderNumber = String(reverse._id);
  const payload = buildCreateInvoicePayload({
    orderNumber,
    products: [
      {
        uniqueCode: "FEE-CANCEL",
        name: "Naknada za otkaz rezervacije",
        type: ProductType.Service,
        quantity: 1,
        unitRetailPrice: toGross(retainedCents / 100),
        taxRateLabels: [PLEIS_REVENUE_TAX_LABEL],
      },
    ],
    paymentType: paymentTypeForMethod(original.paymentMethod),
    billingInformation,
    note: reservation?.bookingId ? `Rezervacija ${reservation.bookingId}` : undefined,
  });
  const doc = await svc().ensureInvoice({
    kind: "cancel_fee",
    seller: "pleis",
    apiKey: getPleisBillkoApiKey(),
    payload,
    orderType: "userreservations",
    orderId: attempt.orderId,
    orderNumber,
    organization: original.organization,
    companyOrganizer: original.companyOrganizer,
    user: userId,
    uniqueCodePrefix: "FEE-CANCEL",
    extra: { invoiceRole: "cancel_fee", transactionType: 0, reverseEntryId: reverse._id, billingSource },
  });
  if (!doc) return { skipped: "billko_fiscalize_disabled" };
  await linkToReverse(reverse, doc);
  return summary(doc, { billingSource });
}

/* ------------------------------------------------------------ subscription */

async function subscriptionDocument(attempt, reverse, original) {
  const invoice = await BillkoInvoice.findOne({ kind: "subscription", orderNumber: String(original.orderId), status: { $in: [...LIVE_INVOICE, "refunded"] } }).lean();
  if (!invoice?.billkoId) return { skipped: "no_subscription_invoice" };
  const gate = stornoGateOff();
  if (gate) return { skipped: gate, subscriptionInvoiceId: String(invoice._id) };
  const { getPleisBillkoApiKey } = require("../../paymentsIntegrations/billko/billkoCredentials");
  const apiKey = getPleisBillkoApiKey();
  const prior = await BillkoInvoice.countDocuments({ cancelsInvoiceId: invoice._id, kind: "subscription_refund" });
  const refundCents = cents(attempt.amounts?.guestGetsCents ?? attempt.amounts?.cardCents);
  const whole = prior === 0 && (attempt.amounts?.closes || refundCents >= cents(invoice.amount * 100));
  const result = whole
    ? await refundWholeInvoice({ kind: "subscription_refund", original: invoice, reverse, apiKey })
    : await correctInvoice({
        kind: "subscription_refund",
        original: invoice,
        reverse,
        apiKey,
        products: svc().productsForPartialStorno(invoice, toGross(refundCents / 100)),
        note: `Ispravak računa ${invoice.invoiceNumber}`,
        uniqueCodePrefix: "SUB-",
      });
  if (!result.doc) return { skipped: "billko_fiscalize_disabled" };
  await linkToReverse(reverse, result.doc);
  return summary(result.doc, { mode: whole ? "refund_endpoint" : "correction", reused: result.reused });
}

/* ------------------------------------------------------------ entry */

/**
 * Issue the Billko document of one approved refund. Throws on a Billko error, so
 * the side effect is released and retried (refundSideEffects + documentSweeper).
 */
async function issueRefundDocument(attempt, original) {
  if (!attempt || attempt.status !== "approved" || !attempt.reverseEntryId) return { skipped: "not_approved" };
  const reverse = await PaymentLedgerEntry.findById(attempt.reverseEntryId).lean();
  if (!reverse || reverse.status !== "completed") return { skipped: "reverse_not_completed" };

  const existing = await BillkoInvoice.findOne({ reverseEntryId: reverse._id, kind: { $in: REFUND_KINDS } }).lean();
  if (existing?.billkoId) {
    if (String(reverse.refund?.billkoInvoiceId || "") !== String(existing._id)) await linkToReverse(reverse, existing);
    return summary(existing, { reused: true });
  }

  if (attempt.module === "TICKETING") return ticketDocument(attempt, reverse);
  if (attempt.module === "RESERVATION") return cancelFeeDocument(attempt, reverse, original);
  if (attempt.module === "SUBSCRIPTION") return subscriptionDocument(attempt, reverse, original);
  return { skipped: "no_billko_document" };
}

/** Billko documents attached to the refund email / listed with the refund. */
async function refundDocumentsOf(reverseEntryId) {
  if (!reverseEntryId) return [];
  return BillkoInvoice.find({ reverseEntryId, kind: { $in: REFUND_KINDS } }).sort({ createdAt: 1 }).lean();
}

module.exports = { issueRefundDocument, refundDocumentsOf, REFUND_KINDS };
