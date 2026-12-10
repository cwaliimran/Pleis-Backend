/**
 * Subscription history page (Subscription prototype v3.5): every subscription
 * payment with its invoice. Superadmin sees every company; an organizer sees
 * their own company. A manager does not see subscription payments.
 *
 * Source: the payment ledger (module SUBSCRIPTION), written by the
 * subscription billing of phase 3, and the Billko subscription invoice of the
 * payment. The page is small (a few rows per company per year), so all rows of
 * the scope are returned and the page filters, sorts and pages them.
 */
const mongoose = require("mongoose");
const PaymentLedgerEntry = require("../PaymentLedgerEntry.model");
const c = require("./common");

const TYPES = new Set(["first_payment", "renewal", "upgrade", "plan_change"]);
const CARD_BRAND = (b) => {
  const s = String(b || "").toLowerCase();
  if (s.includes("master")) return "mastercard";
  if (s.includes("visa")) return "visa";
  return s || "visa";
};

async function collect(scope, query = {}) {
  const filters = c.parseFilters(query.filters);
  const match = { module: "SUBSCRIPTION", transactionType: { $ne: "subscription_refund" } };
  if (!scope.isSuperAdmin) {
    if (scope.isManager || !scope.companyOrganizer) return [];
    match.companyOrganizer = new c.ObjectId(String(scope.companyOrganizer));
  } else {
    const companies = c.asArray(filters.company).filter((id) => c.ObjectId.isValid(id));
    if (companies.length) match.companyOrganizer = { $in: companies.map((id) => new c.ObjectId(id)) };
  }
  const entries = await PaymentLedgerEntry.find(match).sort({ capturedAt: 1 }).limit(c.MAX_SCAN).lean();

  const BillkoInvoice = require("../../../fiscalDocuments/models/BillkoInvoice.model");
  const companyIds = [...new Set(entries.map((e) => String(e.companyOrganizer || "")).filter(Boolean))];
  const [invoices, companies] = await Promise.all([
    // The subscription invoice is keyed by the Monri order number (= the ledger row's orderId).
    BillkoInvoice.find({
      kind: "subscription",
      $or: [
        { orderId: { $in: entries.map((e) => e.orderId).filter(Boolean) } },
        { orderNumber: { $in: entries.map((e) => String(e.orderId || "")).filter(Boolean) } },
      ],
    })
      .select("orderId orderNumber invoiceNumber status")
      .lean(),
    mongoose.model("User").find({ _id: { $in: companyIds } }).select("companyDetails.name firstName lastName").lean(),
  ]);
  const invoiceOf = new Map();
  for (const i of invoices) {
    invoiceOf.set(String(i.orderId), i);
    if (i.orderNumber) invoiceOf.set(String(i.orderNumber), i);
  }
  const companyName = new Map(companies.map((u) => [String(u._id), u.companyDetails?.name || c.fullName(u)]));

  // Declined attempts: no money moved, so no ledger row; they come from the Monri attempts.
  const MonriTransaction = require("../../monri/MonriTransaction");
  const failedMatch = { orderType: "subscription", status: { $in: ["failed", "invalid"] } };
  if (match.companyOrganizer) failedMatch.userId = match.companyOrganizer;
  const failed = await MonriTransaction.find(failedMatch).sort({ createdAt: 1 }).limit(c.MAX_SCAN).lean();
  const failedCompanies = failed.map((t) => String(t.userId || "")).filter((id) => id && !companyName.has(id));
  if (failedCompanies.length) {
    const more = await mongoose.model("User").find({ _id: { $in: failedCompanies } }).select("companyDetails.name firstName lastName").lean();
    for (const u of more) companyName.set(String(u._id), u.companyDetails?.name || c.fullName(u));
  }
  const KIND = { first: "first_payment", renewal: "renewal", upgrade: "upgrade" };
  const failedRows = failed.map((t) => {
    const company = String(t.userId || "");
    const at = t.updatedAt || t.createdAt;
    const kind = KIND[t.subscriptionPayment?.kind] || "renewal";
    return {
      id: String(t._id),
      date: c.zagrebIso(at)?.slice(0, 10) || "",
      companyId: company,
      company: companyName.get(company) || "",
      description: `${{ first_payment: "First payment", renewal: "Renewal", upgrade: "Upgrade" }[kind]} · declined`,
      type: kind,
      periodStart: "",
      periodEnd: "",
      amount: c.round2(Number(t.amount || 0) / 100),
      cardBrand: CARD_BRAND(t.rawCallback?.cc_type),
      cardLast4: String(t.rawCallback?.masked_pan || "").slice(-4) || "••••",
      status: "failed",
      invoice: null,
    };
  });

  // The card a payment used: from Monri's answer (the ledger row of a subscription has none).
  const paidTx = await MonriTransaction.find({ orderNumber: { $in: entries.map((e) => String(e.orderId || "")).filter(Boolean) } })
    .select("orderNumber rawCallback.cc_type rawCallback.masked_pan")
    .lean();
  const cardOf = new Map(paidTx.map((t) => [t.orderNumber, t.rawCallback || {}]));

  const seen = new Set();
  const paidRows = entries
    .map((e) => {
      const company = String(e.companyOrganizer || "");
      const meta = e.subscription || {};
      const note = String(e.notes || "");
      let type = TYPES.has(meta.type) ? meta.type : TYPES.has(e.orderType) ? e.orderType : null;
      if (!type) type = seen.has(company) ? "renewal" : "first_payment";
      seen.add(company);
      const invoice = invoiceOf.get(String(e.orderId));
      const at = e.capturedAt || e.createdAt;
      return {
        id: String(e._id),
        date: c.zagrebIso(at)?.slice(0, 10) || "",
        companyId: company,
        company: companyName.get(company) || "",
        description: meta.description || note || "Pleis subscription",
        type,
        periodStart: meta.periodStart ? c.zagrebIso(meta.periodStart).slice(0, 10) : c.zagrebIso(at)?.slice(0, 10) || "",
        periodEnd: meta.periodEnd ? c.zagrebIso(meta.periodEnd).slice(0, 10) : "",
        amount: c.round2((e.grossCents ?? e.amountCents ?? 0) / 100),
        cardBrand: CARD_BRAND(e.cardBrand || cardOf.get(String(e.orderId))?.cc_type),
        cardLast4: e.cardLast4 || String(cardOf.get(String(e.orderId))?.masked_pan || "").slice(-4) || "••••",
        status: e.paymentStatus === "failed" || e.status === "failed" ? "failed" : "paid",
        invoice: invoice?.invoiceNumber ? { number: invoice.invoiceNumber, downloadable: true, id: String(invoice._id) } : null,
      };
    });
  return [...paidRows, ...failedRows].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

async function list(scope, query = {}) {
  const rows = await collect(scope, query);
  const companies = scope.isSuperAdmin
    ? [...new Map(rows.map((r) => [r.companyId, r.company])).entries()]
        .map(([value, label]) => ({ value, label: label || value }))
        .sort((a, b) => a.label.localeCompare(b.label))
    : undefined;
  return {
    rows,
    meta: { page: 1, limit: rows.length, total: rows.length, totalPages: 1 },
    facets: { company: companies },
  };
}

async function exportCsv(scope, query = {}) {
  const rows = await collect(scope, query);
  return c.toCsv(rows, [
    ["Date", (r) => r.date],
    ...(scope.isSuperAdmin ? [["Company", (r) => r.company]] : []),
    ["Description", (r) => r.description],
    ["Type", (r) => r.type],
    ["Period start", (r) => r.periodStart],
    ["Period end", (r) => r.periodEnd],
    ["Amount (EUR)", (r) => r.amount.toFixed(2)],
    ["Card", (r) => `${r.cardBrand} ${r.cardLast4}`],
    ["Status", (r) => r.status],
    ["Invoice", (r) => r.invoice?.number || ""],
  ]);
}

module.exports = { list, exportCsv };
