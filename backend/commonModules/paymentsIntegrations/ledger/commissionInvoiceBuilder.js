/**
 * Pleis → organizer commission eRačun (Billko v3.5 §9.1, §9.3, §9.6).
 * One invoice per organizer per Fiscalize run; the run (phase 6) selects the
 * rows and sums them, this builder only prints them.
 *
 *   Ticketing / Reservations / Ordering commission   COMM-TICKETING, COMM-RESERVATIONS, COMM-ORDERING
 *   Naknada za obradu plaćanja                       FEE-PROCESSING   Σ processing_fee_cents
 *   Naknada za povrat                                FEE-REFUND       Σ refund_processing_fee_cents, omitted when 0
 *   Naknada za otkaz potvrđene rezervacije           FEE-RES-CANCEL   Σ reservation_cancel_penalty, omitted when 0
 *
 * Tg4 on every line, product type 1, quantity 1, buyer type 2 with a valid OIB
 * (blocked otherwise), createOrUpdateOrganizationCustomer. Reverse rows are
 * already inside the sums, so a module line can be negative; a negative total
 * is issued as transactionType 1 referencing the organizer's earlier commission
 * eRačun (§9.3 Negative total), with the lines sign-flipped.
 *
 * The note lists the statements covered and the settlement (§9.3 Settlement):
 *   Za uplatu            = min(open carry, invoice total), 0 when no carry or total ≤ 0
 *   Zadržano iz isplate  = invoice total − Za uplatu, never negative
 *
 * Never on this invoice: service fee, gateway cost, cancel fee, pleis_net.
 */

const {
  InvoiceType,
  PaymentType,
  ProductType,
  TransactionType,
  toGross,
  buildCreateInvoicePayload,
  resolveReferentDocumentDT,
} = require("../billko/billkoInvoiceBuilder");
const { PLEIS_REVENUE_TAX_LABEL } = require("../billko/taxRateLabels");
const {
  buildOrganizerBillingInformation,
  assertB2bBuyer,
} = require("../../fiscalDocuments/invoice/subscriptionBuilder");

const MODULE_LINE = {
  TICKETING: { uniqueCode: "COMM-TICKETING", name: "Provizija, ulaznice" },
  RESERVATION: { uniqueCode: "COMM-RESERVATIONS", name: "Provizija, rezervacije" },
  ORDERING: { uniqueCode: "COMM-ORDERING", name: "Provizija, narudžbe" },
};
const FEE_LINE = {
  processing: { uniqueCode: "FEE-PROCESSING", name: "Naknada za obradu plaćanja" },
  refund: { uniqueCode: "FEE-REFUND", name: "Naknada za povrat" },
  penalty: { uniqueCode: "FEE-RES-CANCEL", name: "Naknada za otkaz potvrđene rezervacije" },
};

const cents = (v) => Math.round(Number(v) || 0);

function centsToEur(value) {
  return toGross(cents(value) / 100);
}

const eurText = (c) => (cents(c) / 100).toFixed(2);

/** §9.3 Settlement. openCarryCents is the organizer's open carry as a positive amount. */
function settlementOf(totalCents, openCarryCents) {
  const total = cents(totalCents);
  const carry = Math.max(0, cents(openCarryCents));
  const amountDueCents = total > 0 ? Math.min(carry, total) : 0;
  const amountRetainedCents = Math.max(0, total - amountDueCents);
  return { amountDueCents, amountRetainedCents };
}

function normalizeModule(module) {
  const m = String(module || "ORDERING").toUpperCase();
  if (m === "RESERVATIONS") return "RESERVATION";
  return m;
}

/**
 * @param {object} input
 * @param {string} input.orderNumber                 unique per organizer + run (contains the run id)
 * @param {string} [input.fiscalizeRunId]
 * @param {string[]} [input.statementIds]
 * @param {object} input.user                        organizer company user (companyDetails)
 * @param {object} [input.organization]
 * @param {Array<{module, commissionCents}>} input.moduleLines
 * @param {number} [input.processingFeeCents]        Σ processing_fee_cents (reverse rows included)
 * @param {number} [input.refundProcessingFeeCents]  Σ refund_processing_fee_cents (P2, cause organizer)
 * @param {number} [input.penaltyCents]              Σ reservation_cancel_penalty
 * @param {number} [input.openCarryCents]            open carry (positive), for Za uplatu
 * @param {number} [input.amountDueCents]            phase 6 may pass both settlement amounts itself
 * @param {number} [input.amountRetainedCents]
 * @param {object} [input.referenceInvoice]          earlier commission BillkoInvoice, for a negative total
 * @param {Date}   [input.dateOfService]
 * @param {string} [input.statementOrBatchRef]       legacy: printed when no statement ids are given
 * @returns {object} Billko payload, with non-enumerable `meta` { totalCents, amountDueCents, amountRetainedCents, negative }
 */
function buildCommissionInvoicePayload(input) {
  const byModule = new Map();
  for (const line of input.moduleLines || []) {
    const m = normalizeModule(line.module);
    byModule.set(m, (byModule.get(m) || 0) + cents(line.commissionCents));
  }
  const lines = [];
  for (const m of ["TICKETING", "RESERVATION", "ORDERING"]) {
    const c = byModule.get(m) || 0;
    if (c) lines.push({ ...MODULE_LINE[m], cents: c });
  }
  for (const [m, c] of byModule) {
    if (!MODULE_LINE[m] && c) lines.push({ uniqueCode: `COMM-${m}`, name: `Provizija, ${m.toLowerCase()}`, cents: c });
  }
  if (cents(input.processingFeeCents)) lines.push({ ...FEE_LINE.processing, cents: cents(input.processingFeeCents) });
  if (cents(input.refundProcessingFeeCents) > 0) lines.push({ ...FEE_LINE.refund, cents: cents(input.refundProcessingFeeCents) });
  if (cents(input.penaltyCents) > 0) lines.push({ ...FEE_LINE.penalty, cents: cents(input.penaltyCents) });

  const totalCents = lines.reduce((n, l) => n + l.cents, 0);
  if (!lines.length || totalCents === 0) {
    const err = new Error("commission_invoice_empty");
    err.statusCode = 400;
    throw err;
  }
  const negative = totalCents < 0;
  if (negative && !(input.referenceInvoice?.invoiceNumber)) {
    const err = new Error("commission_negative_without_reference");
    err.statusCode = 400;
    throw err;
  }

  const sign = negative ? -1 : 1;
  const products = lines.map((l) => ({
    uniqueCode: l.uniqueCode,
    name: l.name,
    type: ProductType.Service,
    quantity: 1,
    unitRetailPrice: centsToEur(sign * l.cents),
    taxRateLabels: [PLEIS_REVENUE_TAX_LABEL],
  }));

  const settlement =
    input.amountDueCents != null || input.amountRetainedCents != null
      ? { amountDueCents: Math.max(0, cents(input.amountDueCents)), amountRetainedCents: Math.max(0, cents(input.amountRetainedCents)) }
      : settlementOf(totalCents, input.openCarryCents);

  const statements = (input.statementIds || []).filter(Boolean);
  const noteParts = [
    "Zbirna naplata komisije.",
    input.fiscalizeRunId ? `Fiscalize run: ${input.fiscalizeRunId}.` : null,
    statements.length ? `Izvodi: ${statements.join(", ")}.` : input.statementOrBatchRef ? `Obračun: ${input.statementOrBatchRef}.` : null,
    negative ? `Ispravak računa ${input.referenceInvoice.invoiceNumber}.` : null,
    `Za uplatu: EUR ${eurText(settlement.amountDueCents)}.`,
    `Zadržano iz isplate: EUR ${eurText(settlement.amountRetainedCents)}.`,
  ].filter(Boolean);

  const payload = buildCreateInvoicePayload({
    orderNumber: String(input.orderNumber),
    products,
    paymentType: PaymentType.Other,
    billingInformation: assertB2bBuyer(buildOrganizerBillingInformation(input.user, input.organization)),
    invoiceType: InvoiceType.Normal,
    createOrUpdateOrganizationCustomer: true,
    // buildCreateInvoicePayload formats the date itself.
    dateOfService: input.dateOfService || undefined,
    note: noteParts.join(" "),
    ...(negative
      ? {
          transactionType: TransactionType.Refund,
          referentDocumentNumber: input.referenceInvoice.invoiceNumber,
          referentDocumentDT: resolveReferentDocumentDT(input.referenceInvoice),
        }
      : {}),
  });
  Object.defineProperty(payload, "meta", {
    enumerable: false,
    value: { totalCents, negative, fiscalizeRunId: input.fiscalizeRunId || null, statementIds: statements, ...settlement },
  });
  return payload;
}

const { isBillkoFiscalizeEnabled } = require("../billko/billkoClient");

module.exports = {
  buildCommissionInvoicePayload,
  settlementOf,
  isBillkoFiscalizeEnabled,
  centsToEur,
  MODULE_LINE,
  FEE_LINE,
};
