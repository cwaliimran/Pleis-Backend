const moment = require("moment-timezone");
const { getCallbackUrl } = require("./billkoClient");
const {
  PLEIS_REVENUE_TAX_LABEL,
  VOUCHER_TAX_LABEL,
  isValidTaxRateLabel,
} = require("./taxRateLabels");

const BILLKO_TZ = "Europe/Zagreb";

const InvoiceFormat = { A4Paper: 3 };
// Billko §11.2: type 0 Normal, 1 Proforma, 2 Copy, 3 Training; production always 0.
// The B2B eRačun route is Billko open item 2 (§15): until it is confirmed, B2B
// invoices go as type 0 with buyer type 2 + OIB and createOrUpdateOrganizationCustomer.
const InvoiceType = { Normal: 0, Proforma: 1, Copy: 2, Training: 3 };
const TransactionType = { Sale: 0, Refund: 1 };
const ProductType = { Service: 1, Ticket: 4 };
const PaymentType = {
  Other: 0,
  Cash: 1,
  Card: 2,
  Check: 3,
  WireTransfer: 4,
  Voucher: 5,
};
const BillingType = { Person: 1, Company: 2 };

function toGross(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

/**
 * The one place Billko dates are formatted (§11.4). The test host (8 Dec 2026)
 * rejects dd.MM.yyyyTHH:mm:ss with "not in a supported DateTimeOffset format";
 * it takes ISO 8601 with the offset, which is also what it returns
 * (dateAndTimeOfIssue "2026-12-08T06:30:24+01:00").
 */
function formatBillkoDate(date = new Date()) {
  return moment(date).tz(BILLKO_TZ).format("YYYY-MM-DDTHH:mm:ssZ");
}

function splitStreet(fullAddress = "") {
  const trimmed = String(fullAddress || "").trim();
  const match = trimmed.match(/^(.*?)[\s,]+(\d+[a-zA-Z0-9/-]*)$/);
  if (match) {
    return { street: match[1].trim() || "Address", streetNumber: match[2] };
  }
  return { street: trimmed || "Address", streetNumber: "1" };
}

function countryCode(country) {
  if (!country) return "hr";
  const value = String(country).trim();
  if (value.toUpperCase() === "USA") return "us";
  if (value.length === 2) return value.toLowerCase();
  const map = {
    croatia: "hr",
    hrvatska: "hr",
    germany: "de",
    austria: "at",
    slovenia: "si",
    italy: "it",
  };
  return map[value.toLowerCase()] || "hr";
}

function mapGatewayPaymentType(paymentMethod) {
  if (paymentMethod === "cash") return PaymentType.Cash;
  return PaymentType.Card;
}

/**
 * Billko §11.3 for the guest-facing Pleis invoices (ticket, service fee, cancel
 * fee): card, Apple Pay, Google Pay → 2 Card; KEKS Pay, Aircash and anything
 * else captured through Pleis (voucher, mixed) → 0 Other.
 */
function paymentTypeForMethod(paymentMethod) {
  const m = String(paymentMethod || "").toLowerCase();
  if (["card", "applepay", "googlepay", "apple_pay", "google_pay"].includes(m)) return PaymentType.Card;
  if (m === "cash") return PaymentType.Cash;
  return PaymentType.Other;
}

function trimName(value) {
  return String(value || "").trim();
}

function isPlaceholderPersonName(firstName, lastName) {
  const joined = [firstName, lastName]
    .map(trimName)
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return !joined || joined === "guest" || joined === "guest user";
}

function personNameFromParts(...sources) {
  for (const source of sources) {
    if (!source) continue;
    const firstName = trimName(source.firstName);
    const lastName = trimName(source.lastName || source.surName);
    if (!isPlaceholderPersonName(firstName, lastName)) {
      return { firstName, lastName };
    }
  }
  return { firstName: "", lastName: "" };
}

function buildBillingInformation(billing, fallback = {}) {
  const address = billing?.billingAddress || {};
  const { street, streetNumber } = splitStreet(address.address || fallback.address || "");
  const isCompany =
    billing?.type === "company" ||
    billing?.type === 2 ||
    Boolean(billing?.companyName && billing?.personalIdentificationNumber);

  const payload = {
    type: isCompany ? BillingType.Company : BillingType.Person,
    emailAddress: billing?.email || fallback.email || "",
    address: {
      street,
      streetNumber,
      city: address.city || fallback.city || "",
      zipCode: address.postalCode || fallback.postalCode || "",
      countryCode: countryCode(address.country || fallback.country),
    },
  };

  if (isCompany) {
    payload.companyName = billing.companyName;
    payload.personalIdentificationNumber = billing.personalIdentificationNumber;
  } else {
    const person = personNameFromParts(fallback, billing);
    payload.firstName = person.firstName || "Guest";
    payload.lastName = person.lastName;
  }

  if (billing?.phone) payload.phoneNumber = billing.phone;
  return payload;
}

function productTotal(products) {
  return toGross(
    products.reduce(
      (sum, product) => sum + toGross(product.unitRetailPrice) * Number(product.quantity || 0),
      0,
    ),
  );
}

function buildCreateInvoicePayload({
  orderNumber,
  products,
  paymentType,
  billingInformation,
  dateOfService,
  note,
  createOrUpdateOrganizationCustomer = false,
  invoiceType = InvoiceType.Normal,
  transactionType = TransactionType.Sale,
  referentDocumentNumber,
  referentDocumentDT,
}) {
  const total = productTotal(products);
  if (products.some((product) => !isValidTaxRateLabel(product.taxRateLabels?.[0]))) {
    const error = new Error("billko_unknown_tax_rate_label");
    error.statusCode = 400;
    throw error;
  }

  const payload = {
    invoiceFormat: InvoiceFormat.A4Paper,
    fiscalizeInvoice: true,
    type: invoiceType,
    transactionType,
    orderNumber: String(orderNumber),
    payment: [{ amount: total, paymentType }],
    products,
    billingInformation,
    returnUrl: getCallbackUrl(),
  };

  if (dateOfService) payload.dateOfService = formatBillkoDate(dateOfService);
  if (note) payload.note = note;
  if (createOrUpdateOrganizationCustomer) {
    payload.createOrUpdateOrganizationCustomer = true;
  }
  // Billko requires the referent pair together (full refund uses /invoices/refund instead).
  if (referentDocumentNumber || referentDocumentDT) {
    if (!referentDocumentNumber || !referentDocumentDT) {
      const error = new Error("billko_referent_pair_incomplete");
      error.statusCode = 400;
      throw error;
    }
    payload.referentDocumentNumber = String(referentDocumentNumber);
    payload.referentDocumentDT = String(referentDocumentDT);
  }

  return payload;
}

/**
 * Partial ticket storno: new invoice with transactionType Refund + referent pair.
 * Full invoice cancel uses POST /invoices/refund instead (Billko §4.5 / §12).
 */
function buildPartialRefundInvoicePayload({
  orderNumber,
  products,
  paymentType,
  billingInformation,
  referentDocumentNumber,
  referentDocumentDT,
  note,
}) {
  return buildCreateInvoicePayload({
    orderNumber,
    products,
    paymentType,
    billingInformation,
    note,
    transactionType: TransactionType.Refund,
    referentDocumentNumber,
    referentDocumentDT,
  });
}

/**
 * Issue time of the invoice a correction refers to, as Billko recorded it. The
 * create response has no issue time: refundDocuments reads it with GET
 * /invoices/{id} and stores it in rawResponse.dateAndTimeOfIssue first. The
 * local createdAt (seconds later) is the last resort.
 */
function resolveReferentDocumentDT(invoice = {}) {
  const raw = invoice.rawResponse || {};
  const recorded = raw.dateAndTimeOfIssue || raw.DateAndTimeOfIssue || raw.dateOfIssue;
  if (recorded) {
    // Old rows may hold dd.MM.yyyyTHH:mm:ss; Billko takes ISO 8601 with offset.
    const legacy = moment.tz(String(recorded), "DD.MM.YYYYTHH:mm:ss", true, BILLKO_TZ);
    return legacy.isValid() ? formatBillkoDate(legacy.toDate()) : String(recorded);
  }
  return formatBillkoDate(invoice.createdAt || new Date());
}

/** Full ticket storno when refund covers the ticket invoice amount (fee kept separately). */
function isFullTicketRefund(refundAmount, ticketAmount) {
  if (refundAmount == null) return true;
  const ticket = toGross(ticketAmount);
  if (!(ticket > 0)) return true;
  return toGross(refundAmount) + 0.0001 >= ticket;
}

function buildServiceFeeProducts(ticketLines, feeTotal) {
  const totalQty = ticketLines.reduce((sum, line) => sum + line.quantity, 0) || 1;
  const unit = toGross(feeTotal / totalQty);
  let allocated = 0;
  return ticketLines.map((line, index) => {
    let unitPrice = unit;
    if (index === ticketLines.length - 1) {
      unitPrice = toGross((toGross(feeTotal) - allocated) / line.quantity);
    }
    allocated = toGross(allocated + unitPrice * line.quantity);
    return {
      uniqueCode: `FEE-${String(line.uniqueCode || line.ticketId).replace(/^TCK-/, "")}`,
      name: `Service fee — ${line.name}`,
      type: ProductType.Service,
      quantity: line.quantity,
      unitRetailPrice: unitPrice,
      taxRateLabels: [PLEIS_REVENUE_TAX_LABEL],
    };
  });
}

function buildTicketProducts(ticketLines, organizerAttributionNote) {
  return ticketLines.map((line) => ({
    uniqueCode: line.uniqueCode,
    name: line.name,
    type: ProductType.Ticket,
    quantity: line.quantity,
    unitRetailPrice: toGross(line.unitRetailPrice),
    taxRateLabels: [line.taxRateLabel],
    note: organizerAttributionNote,
  }));
}

function buildServiceProducts(lines, organizerAttributionNote) {
  return lines.map((line) => ({
    uniqueCode: line.uniqueCode,
    name: line.name,
    type: ProductType.Service,
    quantity: line.quantity,
    unitRetailPrice: toGross(line.unitRetailPrice),
    taxRateLabels: [line.taxRateLabel],
    ...(organizerAttributionNote ? { note: organizerAttributionNote } : {}),
  }));
}

function scaleLinesToGross(lines, targetGross) {
  const current = productTotal(lines);
  const target = toGross(targetGross);
  if (!lines.length || current <= 0 || target <= 0 || current === target) {
    return lines;
  }
  let allocated = 0;
  return lines.map((line, index) => {
    if (index === lines.length - 1) {
      const remaining = toGross(target - allocated);
      const unitRetailPrice = toGross(remaining / line.quantity);
      return { ...line, unitRetailPrice };
    }
    const share = (toGross(line.unitRetailPrice) * line.quantity) / current;
    const lineTotal = toGross(target * share);
    const unitRetailPrice = toGross(lineTotal / line.quantity);
    allocated = toGross(allocated + unitRetailPrice * line.quantity);
    return { ...line, unitRetailPrice };
  });
}

function buildOrganizerAttributionNote(organizer) {
  const parts = [
    organizer?.companyName,
    organizer?.address,
    organizer?.oib ? `OIB ${organizer.oib}` : null,
  ].filter(Boolean);
  return `Stavka zaračunata u ime i za račun Organizatora: ${parts.join(", ")}.`;
}

module.exports = {
  BILLKO_TZ,
  InvoiceFormat,
  InvoiceType,
  TransactionType,
  ProductType,
  PaymentType,
  BillingType,
  toGross,
  formatBillkoDate,
  splitStreet,
  countryCode,
  mapGatewayPaymentType,
  paymentTypeForMethod,
  isPlaceholderPersonName,
  personNameFromParts,
  buildBillingInformation,
  productTotal,
  buildCreateInvoicePayload,
  buildPartialRefundInvoicePayload,
  resolveReferentDocumentDT,
  isFullTicketRefund,
  buildServiceFeeProducts,
  buildTicketProducts,
  buildServiceProducts,
  scaleLinesToGross,
  buildOrganizerAttributionNote,
  PLEIS_REVENUE_TAX_LABEL,
  VOUCHER_TAX_LABEL,
};
