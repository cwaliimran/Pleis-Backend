/**
 * Contract download (Subscription spec v3.5 §10): the current contract between the
 * Company and Pleis as a PDF — parties, the plan and its price, commissions and
 * terms, billing dates, and the PSA / DPA versions the Company accepted. Rendered
 * from the live subscription each time (it changes with the plan).
 */
const { htmlToPdfBuffer } = require("../../fiscalDocuments/invoice/htmlToPdf");
const pricing = require("./subscriptionPricing");
const svc = require("./companySubscriptionService");
const { loadPlatformDefaults } = require("./platformDefaults");

const esc = (v) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
const eur = (v) => (v == null ? "—" : `€${Number(v).toFixed(2)}`);
const pct = (v) => (v == null ? "—" : `${Number(v)} %`);
const date = (d) => {
  if (!d) return "—";
  const x = new Date(d);
  return `${String(x.getUTCDate()).padStart(2, "0")}.${String(x.getUTCMonth() + 1).padStart(2, "0")}.${x.getUTCFullYear()}.`;
};
const MOD = { ordering: "Ordering", reservations: "Reservations", ticketing: "Ticketing", loyalty: "Loyalty" };
const CONTRACT = { monthly: "Monthly", annual: "Annual", twoyear: "Two-year" };

async function acceptedAgreements(companyId) {
  const ConsentLog = require("../../legal/ConsentLog");
  const rows = await ConsentLog.find({ user: companyId, documentType: { $in: ["psa", "dpa"] } })
    .sort({ acceptedAt: -1 })
    .select("documentType documentVersion acceptedAt")
    .lean();
  const latest = {};
  for (const r of rows) if (!latest[r.documentType]) latest[r.documentType] = r;
  return latest;
}

async function contractHtml(companyId) {
  const D = await loadPlatformDefaults();
  const sub = await svc.loadForCompany(companyId);
  const view = await svc.viewOf(sub, { role: "organizer", D });
  const { User } = require("@UsersModel");
  const company = await User.findById(companyId).select("companyDetails firstName lastName email username").lean();
  const cd = company?.companyDetails || {};
  const R = view.effective;
  const p = view.price;
  const signed = await acceptedAgreements(companyId);
  const pleis = {
    name: process.env.PLEIS_LEGAL_NAME || "Utopia Technologies d.o.o.",
    oib: process.env.PLEIS_OIB || "",
    address: process.env.PLEIS_ADDRESS || "",
  };
  const row = (k, v) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`;
  const months = pricing.TERM_MONTHS[view.plan.contract] || 1;
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Contract ${esc(view.contractNumber)}</title>
<style>
  body { font-family: Arial, Helvetica, sans-serif; color: #14181F; font-size: 10.5pt; line-height: 1.45; }
  h1 { font-size: 18pt; margin: 0 0 4px; } h2 { font-size: 12pt; margin: 22px 0 6px; }
  .meta { color: #6B7280; font-size: 9pt; }
  table { border-collapse: collapse; width: 100%; } th, td { border: 1px solid #d1d5db; padding: 5px 8px; text-align: left; vertical-align: top; }
  th { width: 38%; background: #f7f7f8; font-weight: 600; }
  .parties { display: flex; gap: 16px; } .parties div { flex: 1; border: 1px solid #d1d5db; padding: 8px 10px; }
</style></head>
<body>
  <h1>Pleis subscription contract</h1>
  <div class="meta">Contract ${esc(view.contractNumber)} · issued ${esc(date(new Date()))}</div>

  <h2>Parties</h2>
  <div class="parties">
    <div><b>Pleis</b><br>${esc(pleis.name)}${pleis.oib ? `<br>OIB ${esc(pleis.oib)}` : ""}${pleis.address ? `<br>${esc(pleis.address)}` : ""}</div>
    <div><b>Company</b><br>${esc(cd.name || view.company)}${cd.oib ? `<br>OIB ${esc(cd.oib)}` : ""}${cd.location?.fullAddress ? `<br>${esc(cd.location.fullAddress)}` : ""}${cd.representativeName ? `<br>Represented by ${esc(cd.representativeName)}` : ""}<br>Contract holder: ${esc(view.contractHolder)}</div>
  </div>

  <h2>Plan</h2>
  <table>
    ${row("Modules", view.plan.modules.length ? `Pleis Base, ${view.plan.modules.map((m) => MOD[m]).join(", ")}` : "Pleis Base")}
    ${row("Number of organizations", view.plan.orgs)}
    ${row("Contract type", CONTRACT[view.plan.contract])}
    ${row("Renewal", view.renewalMode === "automatic" ? "Automatic" : "Manual")}
    ${row("Status", view.status)}
  </table>

  <h2>Price</h2>
  <table>
    ${row("Monthly modules", eur(p.base))}
    ${p.bundlePct ? row(`Bundle discount (−${p.bundlePct} %)`, eur(p.afterBundle)) : ""}
    ${p.orgs > 1 || p.perOrgPct !== 100 ? row(`${p.orgs} organizations × ${p.perOrgPct} %`, eur(p.total)) : ""}
    ${p.termPct ? row(`Term discount (−${p.termPct} %)`, `−${eur(p.termDiscount)}`) : ""}
    ${p.loweredPct ? row(`Lowered price (−${p.loweredPct} %)`, eur(p.monthly)) : ""}
    ${row("Monthly price (net)", eur(p.monthly))}
    ${row(`Price per period (${months === 1 ? "1 month" : `${months} months`}, net)`, eur(p.period))}
    ${row("Billing setup fee (one-time, net)", `${eur(R.prices.billing)}${p.billingSetupPaidAt ? ` · paid ${date(p.billingSetupPaidAt)}` : ""}`)}
  </table>
  <div class="meta">Prices are net; VAT is added on the invoice.</div>

  <h2>Commissions and terms</h2>
  <table>
    ${row("Ordering commission", `${pct(R.comm.ordering)} per order`)}
    ${row("Reservations commission", `${pct(R.comm.reservations)} of the minimum spend${R.resFloor ? `, min ${eur(R.resFloor)}` : ""}${R.resCap ? `, max ${eur(R.resCap)}` : ""}`)}
    ${row("Ticketing commission", `${pct(R.comm.ticketing)} per ticket`)}
    ${row("Ticketing service fee (paid by the buyer, gross)", `${pct(R.svc.rate)} + ${eur(R.svc.fix)}, VAT ${pct(R.svc.vat)}`)}
    ${row("Processing fee", `${pct(R.comm.proc)} of what Pleis collects; also charged on a refund the Company causes`)}
    ${row("Free allowance", `${R.allow.res} reservations and ${R.allow.ord} orders per calendar month without commission; the processing fee is still charged`)}
  </table>

  <h2>Billing</h2>
  <table>
    ${row("Customer since", date(view.startDate))}
    ${row("Current period", view.currentPeriodStart ? `${date(view.currentPeriodStart)} – ${date(view.nextDueAt)}` : "—")}
    ${row("Next due", date(view.nextDueAt))}
    ${row("Payment", "Paid in advance for each period. An unpaid period has 10 days of grace; then the paid modules end and Pleis Base stays.")}
  </table>

  <h2>Agreements</h2>
  <table>
    ${row("Partner Service Agreement", signed.psa ? `version ${signed.psa.documentVersion}, accepted ${date(signed.psa.acceptedAt)}` : "not accepted")}
    ${row("Data Processing Agreement", signed.dpa ? `version ${signed.dpa.documentVersion}, accepted ${date(signed.dpa.acceptedAt)}` : "not accepted")}
  </table>
</body></html>`;
}

async function contractPdf(companyId) {
  const html = await contractHtml(companyId);
  const sub = await svc.loadForCompany(companyId);
  return { buffer: await htmlToPdfBuffer(html), fileName: `${sub.contractNumber || "pleis-contract"}.pdf` };
}

module.exports = { contractHtml, contractPdf };
