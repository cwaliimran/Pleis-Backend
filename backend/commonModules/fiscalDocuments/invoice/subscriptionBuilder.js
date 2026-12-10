/**
 * Subscription invoice, Pleis → organizer company (Billko v3.5 §9.1, §9.2, §9.5).
 *
 *   Seller PLEIS (PLEIS key), buyer type 2 with company name + valid OIB, Tg4 on
 *   every line, product type 1, paymentType 2 Card (Monri), dateOfService = the
 *   period start, createOrUpdateOrganizationCustomer so repeat invoices stay linked.
 *
 *   first / renewal  one line per monthly module (SUB-ORDERING, SUB-RESERVATIONS,
 *                    SUB-LOYALTY), the period amount split by the module list
 *                    prices, the period in the description; the billing setup fee
 *                    as its own line (SUB-BILLING-SETUP) when charged.
 *   upgrade          its own invoice: one line per added module for its share of
 *                    (new − old monthly) × months left, or one SUB-UPGRADE line
 *                    when only the organization count grew.
 *
 * Amounts come from transaction.subscriptionPayment (euros); a transaction without
 * it falls back to transaction.amount, which is in minor units (cents).
 */
const moment = require("moment-timezone");
const {
  InvoiceType,
  PaymentType,
  BillingType,
  ProductType,
  toGross,
  buildCreateInvoicePayload,
  splitStreet,
  countryCode,
  BILLKO_TZ,
} = require("../../paymentsIntegrations/billko/billkoInvoiceBuilder");
const { PLEIS_REVENUE_TAX_LABEL } = require("../../paymentsIntegrations/billko/taxRateLabels");
const { isValidOib } = require("../../paymentsIntegrations/ledger/ibanOibValidation");

const MODULE_CODE = { ordering: "SUB-ORDERING", reservations: "SUB-RESERVATIONS", loyalty: "SUB-LOYALTY", ticketing: "SUB-TICKETING" };
const MODULE_NAME = {
  ordering: "Pleis Ordering modul",
  reservations: "Pleis Reservations modul",
  loyalty: "Pleis Loyalty modul",
  ticketing: "Pleis Ticketing modul",
};
const MONTHLY_MODULES = ["ordering", "reservations", "loyalty"];

function buildOrganizerBillingInformation(user, organization) {
  const details = user?.companyDetails || {};
  const location = details.location || organization?.location || {};
  const { street, streetNumber } = splitStreet(
    location.fullAddress || details.address || organization?.basicInfo?.address || "",
  );
  const name = details.name || organization?.basicInfo?.name || "";
  const [firstName, ...rest] = String(
    `${user?.firstName || ""} ${user?.lastName || ""}`.trim() || "Organizer",
  ).split(" ");

  const payload = {
    type: name ? BillingType.Company : BillingType.Person,
    emailAddress: user?.email || "",
    address: {
      street,
      streetNumber,
      city: location.city || "",
      zipCode: location.postalCode || "",
      countryCode: countryCode(location.country),
    },
  };

  if (name) {
    payload.companyName = name;
    payload.personalIdentificationNumber = details.oib || details.personalIdentificationNumber || "";
  } else {
    payload.firstName = firstName || "Organizer";
    payload.lastName = rest.join(" ") || "User";
  }

  return payload;
}

/**
 * §9.1: every bill to an organizer is B2B, buyer type 2 with company name and a
 * valid OIB. An organizer without one is blocked before any invoice is built.
 */
function assertB2bBuyer(billingInformation) {
  const ok =
    billingInformation?.type === BillingType.Company &&
    String(billingInformation.companyName || "").trim() &&
    isValidOib(billingInformation.personalIdentificationNumber);
  if (!ok) {
    const error = new Error("billko_buyer_oib_invalid");
    error.statusCode = 400;
    throw error;
  }
  return billingInformation;
}

function formatPeriodDate(date) {
  return moment(date).tz(BILLKO_TZ).format("DD.MM.YYYY");
}

function periodDescription(period) {
  if (!period?.start || !period?.end) return "";
  // The period ends the day before the next due date.
  const end = moment(period.end).tz(BILLKO_TZ).subtract(1, "day");
  return `Pretplata ${formatPeriodDate(period.start)} - ${end.format("DD.MM.YYYY")}`;
}

/** Split `total` over `weights` (half-up to the cent); the last line takes the rest. */
function allocate(total, weights) {
  const sum = weights.reduce((n, w) => n + w, 0);
  const shares = weights.map((w) => (sum > 0 ? w / sum : 1 / weights.length));
  let allocated = 0;
  return shares.map((share, i) => {
    if (i === shares.length - 1) return toGross(total - allocated);
    const part = toGross(total * share);
    allocated = toGross(allocated + part);
    return part;
  });
}

function moduleLines(modules, amount, prices, description) {
  const monthly = (modules || []).filter((m) => MONTHLY_MODULES.includes(m));
  if (!(amount > 0)) return [];
  if (!monthly.length) {
    return [{ uniqueCode: "SUB-BASE", name: "Pleis pretplata", amount }];
  }
  const parts = allocate(amount, monthly.map((m) => Number(prices?.[m] || 0)));
  return monthly.map((m, i) => ({ uniqueCode: MODULE_CODE[m], name: MODULE_NAME[m], amount: parts[i], description }));
}

/**
 * @param {object} input
 * @param {object} input.transaction   MonriTransaction (orderType subscription)
 * @param {object} input.user          organizer company user (companyDetails)
 * @param {object} [input.organization]
 * @param {object} [input.period]      { start, end } of the invoiced period
 * @param {object} [input.prices]      module list prices (platform defaults), for the split
 * @param {string[]} [input.addedModules] upgrade: the modules the upgrade added
 */
function buildSubscriptionInvoicePayload({ transaction, user, organization, period = null, prices = null, addedModules = null }) {
  const sp = transaction.subscriptionPayment || null;
  const kind = sp?.kind || "first";
  const modules = sp?.plan?.modules || transaction.subscriptionTypes || [];
  const description = periodDescription(period);
  const total = sp ? null : toGross(Number(transaction.amount || 0) / 100);

  let lines;
  if (!sp) {
    lines = moduleLines(modules, total, prices, description);
  } else if (kind === "upgrade") {
    const upCharge = toGross(sp.upCharge || 0);
    const added = (addedModules || []).filter((m) => MONTHLY_MODULES.includes(m));
    const months = Number(sp.monthsLeft || 0);
    const upDescription = [description, months ? `${months} mj.` : ""].filter(Boolean).join(", ");
    lines =
      upCharge > 0 && added.length
        ? moduleLines(added, upCharge, prices, upDescription)
        : upCharge > 0
          ? [{ uniqueCode: "SUB-UPGRADE", name: "Pleis pretplata, nadogradnja", amount: upCharge, description: upDescription }]
          : [];
  } else {
    lines = moduleLines(modules, toGross(sp.periodAmount || 0), prices, description);
  }
  if (sp && Number(sp.setupFee) > 0) {
    lines.push({ uniqueCode: "SUB-BILLING-SETUP", name: "Postavljanje naplate", amount: toGross(sp.setupFee) });
  }
  lines = lines.filter((l) => l.amount > 0);
  if (!lines.length) {
    const error = new Error("subscription_invoice_empty");
    error.statusCode = 400;
    throw error;
  }

  const products = lines.map((l) => ({
    uniqueCode: l.uniqueCode,
    name: l.name,
    ...(l.description ? { description: l.description } : {}),
    type: ProductType.Service,
    quantity: 1,
    unitRetailPrice: l.amount,
    taxRateLabels: [PLEIS_REVENUE_TAX_LABEL],
  }));

  const billingInformation = assertB2bBuyer(buildOrganizerBillingInformation(user, organization));
  return buildCreateInvoicePayload({
    orderNumber: transaction.orderNumber,
    products,
    paymentType: transaction.paymentMethod === "cash" ? PaymentType.Cash : PaymentType.Card,
    billingInformation,
    invoiceType: InvoiceType.Normal,
    createOrUpdateOrganizationCustomer: true,
    dateOfService: period?.start || undefined,
    note: "eRačun za pretplatu organizatora.",
  });
}

module.exports = {
  buildSubscriptionInvoicePayload,
  buildOrganizerBillingInformation,
  assertB2bBuyer,
  periodDescription,
  allocate,
  MODULE_CODE,
};
