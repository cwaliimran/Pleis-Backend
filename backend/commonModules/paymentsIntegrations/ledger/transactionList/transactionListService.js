/**
 * Transaction list on the payment ledger (Requirement Set v13.13 P2: #1–#4,
 * #8, #9, #10, #124, #127; Transaction Module Filters v5; prototype v12.8).
 *
 * #10  One row per money event. The source is PaymentLedgerEntry, written on a
 *      paid capture only (unique entryKey): a pending, failed or abandoned
 *      Monri attempt never produces a row.
 *      Money is the split STORED on the row at write time (Logging Schema v17;
 *      feeModel.js), so the list, the export and the statement agree to the
 *      cent and an old row never moves when a rate changes. Rows written before
 *      the v17 backfill fall back to a split computed now (flagged).
 * #8   Two visibilities. An organizer never receives the service fee, the
 *      gateway cost or rate, Pleis net / Pleis gross, a ticketing service-fee or
 *      cancel-fee invoice, or the Company / Country scope (Filters v5 §2.5).
 *      Commission and processing fee stay visible: they come out of the
 *      organizer's money. The same rules apply to the CSV export.
 */
const mongoose = require("mongoose");
const PaymentLedgerEntry = require("../PaymentLedgerEntry.model");
const { storedSplit, PURCHASE_TYPE } = require("../ledgerV17");
const feeModel = require("../feeModel");
const { resolveRates } = require("../rateResolver");
const {
  buildPaymentMethodLabel,
  METHOD_LABEL,
} = require("../../../menuItemsAndOrders/paymentMethods");

const ObjectId = mongoose.Types.ObjectId;

// Rows with nothing captured that charge the organizer (Payout v16 §2.2, §2.5, §3.6).
const COST_ROW_TYPES = new Set(["reservation_commission", "reservation_cancel_penalty", "balance_carry"]);
const isReverseType = (t) => /_refund$/.test(String(t || ""));
const intCents = (v) => Math.round(Number(v) || 0);
/** What a reverse row charges on top of its split: P2 (organizer cause) or the cancel fee kept from the guest. */
const refundFeesOf = (entry) => ({
  p2: entry.refund?.causedBy === "organizer" ? intCents(entry.refund?.processingFeeCents) : 0,
  retained: entry.refund?.causedBy === "guest" ? intCents(entry.refund?.guestRetainedCents) : 0,
});

const MODULE_CATEGORY = {
  TICKETING: "ticketing",
  ORDERING: "ordering",
  RESERVATION: "reservations",
  SUBSCRIPTION: "subscriptions",
};
const CATEGORY_MODULE = Object.fromEntries(
  Object.entries(MODULE_CATEGORY).map(([m, c]) => [c, m]),
);

// Date basis → ledger column (prototype v12.8 "Date basis"; Filters v5 §2.3).
// document_generated_at is resolved through the document tables.
const DATE_BASIS_FIELD = {
  captured_at: "capturedAt",
  created_at: "createdAt",
  updated_at: "updatedAt",
  payout_eligible_at: "payoutEligibleAt",
  settled_at: "payoutPaidAt",
  fiscalized_at: "fiscalizedAt",
  excluded_at: "excludedAt",
};

// Filter value (prototype, Logging Schema names) → stored ledger paymentMethod.
const PAYMENT_METHOD_VALUES = {
  card: ["card"],
  apple_pay: ["applePay"],
  google_pay: ["googlePay"],
  cash: ["cash"],
  organizer_pos: ["cardTerminal", "pos", "other", "external"],
  voucher: ["voucher"],
};

const SA_ONLY_INVOICE_KINDS = new Set(["service_fee", "cancel_fee"]);
// Invoice role filter (prototype v12.8) → BillkoInvoice.kind
const INVOICE_ROLE_KINDS = {
  ticketing_service_fee: ["service_fee"],
  ticketing_tickets: ["tickets", "ticket"],
  subscription: ["subscription", "subscription_refund"],
  commission: ["commission"],
  // Phase 5: ticket storno / correction are the refund documents of a ticket invoice.
  refund_storno: ["refund_storno", "storno", "ticket_storno", "ticket_correction", "subscription_refund"],
  cancel_fee: ["cancel_fee"],
};

const EXCLUSION_LABEL = {
  RESERVATION_ACT_NOT_COMMISSIONED: "Reservation prepayment (pre-v17 rule)",
  SUBSCRIPTION_NOT_ORGANIZER_PAYOUT: "Subscription — Pleis revenue",
  OFF_APP_PAYMENT: "Paid at the venue (off-app batch)",
  VOUCHER_FUNDED: "VOUCHER_FUNDED — paid out at the reservation",
  CHARGEBACK: "CHARGEBACK",
  CARRY_INVOICED: "CARRY_INVOICED",
  ZERO_AMOUNT: "Zero amount",
  FREE_RESERVATION: "Free reservation",
};

/* ---------------------------------------------------- reservation display */

/**
 * Reservations like ordering and ticketing (client 16.12.2026).
 *
 * In the ledger: a prepayment written from 16.12.2026 carries its commission on
 * its own row (commissionOnPurchase) and a refund gives it back on its reverse
 * row; nothing is written later. The organizer's cancel penalty stays its own
 * row (reservation_cancel_penalty, invoiced as FEE-RES-CANCEL).
 *
 * In the transaction history the same is SHOWN for every reservation:
 *   payment row   commission C: organizer net − C, Pleis net + C (100 paid,
 *                 1.5 processing, 1 Monri, 6 %: Pleis 6.5, organizer 92.5)
 *   refund row    gives it back: commission − C, organizer net + C, Pleis net − C;
 *                 the organizer's cancel refund also carries the cancel penalty P
 *                 (organizer net − P, Pleis net + P)
 * A prepayment written before 16.12.2026 stores commission 0 and gets its own
 * commission row at check-in or no-show: for it C is folded in for display, C =
 * that row's amount, else what it would charge, min(max(rate × prepaid, floor),
 * cap), with the payment's own rate (the 3 × C penalty base).
 *
 * The folded rows (a paid reservation's commission rows and their reverse, its
 * penalty row) are left out of the list, the tiles and the CSV, so nothing counts
 * twice. A free reservation's rows stay. Over a reservation the rows shown add up
 * to the ledger to the cent.
 */
const RES_PURCHASE = "reservation_purchase";
const RES_REFUND = "reservation_refund";
const RES_FOLDED_TYPES = ["reservation_commission", "reservation_cancel_penalty"];

/** Match clause that leaves the folded rows out (unless a type filter asks for them). */
function foldedReservationRowsClause(types = []) {
  if (types.some((t) => RES_FOLDED_TYPES.includes(t))) return null;
  // Linked to a prepayment (or to a linked commission row): folded. A free
  // reservation's commission or penalty row has no link and stays.
  return { $nor: RES_FOLDED_TYPES.map((t) => ({ transactionType: t, module: "RESERVATION", linkedEntryId: { $ne: null } })) };
}

const resTypeOf = (entry) => entry.transactionType || (entry.module === "RESERVATION" ? RES_PURCHASE : null);

/**
 * What each reservation shows, per reservation id:
 *   foldCents           commission folded into the payment / returning refund (older prepayments only)
 *   commissionRefundId  the refund row that gives it back
 *   rate, floorCents, capCents
 *   penaltyCents, penaltyOnId  the cancel penalty and the row it is shown on
 */
async function reservationDisplayOf(orderIds) {
  const ids = [...new Set(orderIds.filter(Boolean).map(String))];
  const out = new Map();
  if (!ids.length) return out;
  const rows = await PaymentLedgerEntry.find({
    orderId: { $in: ids.map((v) => new ObjectId(v)) },
    module: "RESERVATION",
  })
    .select("orderId transactionType entryKey linkedEntryId status capturedCents amountCents commissionCents commissionOnPurchase rates companyOrganizer refund")
    .sort({ _id: 1 })
    .lean();
  const byOrder = new Map();
  for (const r of rows) {
    const k = String(r.orderId);
    if (!byOrder.has(k)) byOrder.set(k, []);
    byOrder.get(k).push(r);
  }
  const ratesCache = new Map();
  for (const [orderId, list] of byOrder) {
    const purchase = list.find((r) => resTypeOf(r) === RES_PURCHASE);
    if (!purchase) continue;
    // One refund gives the commission back: the completed one, else the one still running.
    // Only declined refunds: the reservation stands and keeps its commission.
    const refunds = list.filter((r) => resTypeOf(r) === RES_REFUND);
    const done = refunds.filter((r) => r.status === "completed");
    const returning = done[0] || refunds.filter((r) => r.status !== "failed").pop() || null;

    let rates = purchase.rates || {};
    let fold = 0;
    // Older prepayment (commission 0 on the row): fold its commission in for display.
    if (!purchase.commissionOnPurchase && !intCents(purchase.commissionCents)) {
      const written = list.find((r) => r.entryKey === `res_commission:${orderId}`);
      const prepaid = Math.max(0, intCents(purchase.capturedCents ?? purchase.amountCents));
      if (written) {
        rates = written.rates || rates;
        fold = intCents(written.commissionCents);
      } else if (prepaid > 0) {
        const company = String(purchase.companyOrganizer || "");
        if (!ratesCache.has(company)) {
          ratesCache.set(company, await resolveRates({ module: "RESERVATION", companyId: purchase.companyOrganizer || null }));
        }
        const current = ratesCache.get(company);
        rates = { ...current, commission: purchase.rates?.commission || current.commission };
        fold = feeModel.reservationCommissionCents({ prepaidCents: prepaid, rates });
      }
      // A commission row netted out without a refund (e.g. a chargeback): nothing was charged.
      if (!returning && list.some((r) => r.entryKey === `res_commission_rev:${orderId}`)) fold = 0;
    }
    // The organizer's cancel penalty sits on its refund, else (no refund approved) on the payment.
    const penalty = list
      .filter((r) => r.transactionType === "reservation_cancel_penalty" && r.linkedEntryId)
      .reduce((n, r) => n + intCents(r.commissionCents), 0);
    const penaltyOn =
      done.find((r) => r.refund?.reasonCode === "reservation_cancelled_by_organizer") ||
      done.find((r) => r.refund?.causedBy === "organizer") ||
      purchase;
    out.set(orderId, {
      foldCents: Math.max(0, fold),
      commissionRefundId: returning ? String(returning._id) : null,
      rate: rates.commission ?? null,
      floorCents: rates.floorCents ?? null,
      capCents: rates.capCents ?? null,
      penaltyCents: penalty,
      penaltyOnId: String(penaltyOn._id),
    });
  }
  return out;
}

/** Cents a reservation row shows on top of what it stores (see above); null when nothing changes. */
function reservationDeltaOf(entry, info) {
  if (!info || entry.module !== "RESERVATION") return null;
  const type = resTypeOf(entry);
  if (type !== RES_PURCHASE && type !== RES_REFUND) return null;
  const id = String(entry._id);
  let C = 0;
  if (type === RES_PURCHASE) C = info.foldCents;
  else if (info.commissionRefundId === id) C = -info.foldCents;
  const P = info.penaltyOnId === id ? info.penaltyCents : 0;
  if (!C && !P) return null;
  return { commission: C, organizer: -C - P, pleis: C + P, penalty: P };
}

const centsToEuro = (cents) => (cents == null ? null : Math.round(Number(cents) || 0) / 100);
const ratePct = (rate) => (rate == null ? null : Math.round(Number(rate) * 1000000) / 10000);
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const toList = (v) =>
  v === undefined || v === null || v === ""
    ? []
    : (Array.isArray(v) ? v : String(v).split(","))
        .map((x) => String(x).trim())
        .filter(Boolean);
const isAny = (v) => v === undefined || v === null || v === "" || v === "any";

const parseDate = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};
const euroParamToCents = (v) => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
};

const fullName = (u) =>
  u ? `${u.firstName || ""} ${u.lastName || ""}`.trim() || u.username || "" : "";

const zagrebShort = (d) => {
  if (!d) return null;
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Zagreb",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(dt);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
};
const fmtEur = (cents) => `€${(Math.abs(Math.round(Number(cents) || 0)) / 100).toFixed(2)}`;

/* ------------------------------------------------------------------ query */

function rangeClause(field, query, minKey, maxKey) {
  const min = euroParamToCents(query[minKey]);
  const max = euroParamToCents(query[maxKey]);
  if (min == null && max == null) return null;
  const r = {};
  if (min != null) r.$gte = min;
  if (max != null) r.$lte = max;
  return { [field]: r };
}

function triState(v) {
  return v === "yes" ? true : v === "no" ? false : null;
}

async function orderIdsWithDocuments({ from, to, invoiceKinds }) {
  const PaymentConfirmation = require("../../../fiscalDocuments/models/PaymentConfirmation.model");
  const BillkoInvoice = require("../../../fiscalDocuments/models/BillkoInvoice.model");
  const range = {};
  if (from) range.$gte = from;
  if (to) range.$lte = to;
  const created = from || to ? { createdAt: range } : {};
  const [conf, inv] = await Promise.all([
    invoiceKinds ? [] : PaymentConfirmation.find(created).select("orderId").limit(50000).lean(),
    BillkoInvoice.find({ ...created, ...(invoiceKinds ? { kind: { $in: invoiceKinds } } : {}) })
      .select("orderId")
      .limit(50000)
      .lean(),
  ]);
  return [...conf, ...inv].map((d) => d.orderId).filter(Boolean);
}

/**
 * Mongo filter for scope + every filter of the list (Filters v5, prototype v12.8).
 * Unknown / unsupported parameters are ignored here and reported in meta.
 */
async function buildMatch(scope, query = {}) {
  const and = [];

  // Scope. A company (the organizer's own, or the one a super admin picked):
  // its organizations + its own subscription payments, which carry no
  // organization. Picked organizations: only their rows. Manager: their
  // organizations only. Super admin with nothing picked: global.
  if (!scope.isSuperAdmin || scope.organizations) {
    const or = [{ organization: { $in: scope.organizations || [] } }];
    if (!scope.isManager && scope.companyOrganizer && !scope.organizationsNarrowed) {
      or.push({
        module: "SUBSCRIPTION",
        companyOrganizer: new ObjectId(String(scope.companyOrganizer)),
      });
    }
    and.push(or.length > 1 ? { $or: or } : or[0]);
  }
  const organization = query.organization;
  if (!isAny(organization) && ObjectId.isValid(String(organization)) && !scope.organizations) {
    and.push({ organization: new ObjectId(String(organization)) });
  }

  const modules = toList(query.module || query.category)
    .map((m) => CATEGORY_MODULE[m] || String(m).toUpperCase())
    .filter((m) => MODULE_CATEGORY[m]);
  if (modules.length) and.push({ module: { $in: modules } });

  const types = toList(query.transactionType);
  if (types.length) {
    // Rows written before v17 have no transactionType: match them by module.
    const legacy = Object.entries(PURCHASE_TYPE)
      .filter(([, t]) => types.includes(t))
      .map(([m]) => m);
    and.push({
      $or: [
        { transactionType: { $in: types } },
        ...(legacy.length ? [{ transactionType: { $exists: false }, module: { $in: legacy } }] : []),
      ],
    });
  }
  // A paid reservation's commission and penalty rows are shown inside its payment and refund rows.
  const folded = foldedReservationRowsClause(types);
  if (folded) and.push(folded);

  const statuses = toList(query.status);
  if (statuses.length) {
    const or = [{ status: { $in: statuses } }];
    if (statuses.includes("completed")) or.push({ status: { $exists: false } });
    // Not a v17 status: an original that stays completed while reverse rows
    // cover part of it (v17 status note). Shown as its own chip in the prototype.
    if (statuses.includes("partially_refunded")) {
      or.push({ status: { $ne: "refunded" }, refundedBaseCents: { $gt: 0 } });
    }
    and.push({ $or: or });
  }

  if (query.refundRelationship === "is_refund") {
    and.push({ transactionType: { $regex: /_refund$/ } });
  } else if (query.refundRelationship === "is_refunded") {
    and.push({ $or: [{ refundedBaseCents: { $gt: 0 } }, { status: "refunded" }] });
  } else if (query.refundRelationship === "unrelated") {
    and.push({
      transactionType: { $not: /_refund$/ },
      status: { $ne: "refunded" },
      $or: [{ refundedBaseCents: { $in: [0, null] } }, { refundedBaseCents: { $exists: false } }],
    });
  }

  const payoutStatuses = toList(query.payoutStatus || query.settlementStatus).map((s) =>
    s === "SETTLED" ? "PAID" : s,
  );
  if (payoutStatuses.length) and.push({ payoutStatus: { $in: payoutStatuses } });

  const tracks = toList(query.track || query.paymentChannel || query.settlementTrack).map((t) =>
    t === "payout" ? "pleis" : t,
  );
  if (tracks.length) and.push({ paymentChannel: { $in: tracks } });

  if (!isAny(query.batch)) {
    if (query.batch === "not-in-a-batch") and.push({ statementId: null });
    else and.push({ statementId: String(query.batch) });
  }

  const exclusion = toList(query.exclusionReason);
  if (exclusion.length) {
    const codes = exclusion.filter((r) => r !== "manual");
    const or = [];
    if (codes.length) or.push({ exclusionReason: { $in: codes } });
    if (exclusion.includes("manual")) {
      or.push({ payoutStatus: "EXCLUDED", excludedBy: { $ne: null } });
    }
    and.push({ $or: or });
  }
  if (query.excludedBy === "system") and.push({ payoutStatus: "EXCLUDED", excludedBy: null });
  if (query.excludedBy === "superadmin") and.push({ payoutStatus: "EXCLUDED", excludedBy: { $ne: null } });

  const served = triState(query.serviceCompleted);
  if (served === true) and.push({ payoutEligibleAt: { $ne: null, $lte: new Date() } });
  if (served === false) and.push({ $or: [{ payoutEligibleAt: null }, { payoutEligibleAt: { $gt: new Date() } }] });

  const fiscal = toList(query.fiscalizationStatus);
  if (fiscal.length) and.push({ fiscalizationStatus: { $in: fiscal } });

  const docStatus = toList(query.documentStatus);
  if (docStatus.length) and.push({ documentStatus: { $in: docStatus } });

  const methods = toList(query.paymentMethod);
  if (methods.length) {
    const or = [];
    const stored = methods.flatMap((m) => PAYMENT_METHOD_VALUES[m] || [m]);
    if (stored.length) or.push({ paymentMethod: { $in: stored } });
    if (methods.includes("voucher")) or.push({ voucherAppliedCents: { $gt: 0 } });
    if (methods.includes("mixed")) or.push({ voucherAppliedCents: { $gt: 0 }, capturedCents: { $gt: 0 } });
    and.push({ $or: or });
  }
  const voucher = triState(query.voucherApplied);
  if (voucher === true) and.push({ voucherAppliedCents: { $gt: 0 } });
  if (voucher === false) and.push({ $or: [{ voucherAppliedCents: { $in: [0, null] } }, { voucherAppliedCents: { $exists: false } }] });

  const brands = toList(query.cardBrand);
  if (brands.length) and.push({ cardBrand: { $in: brands.map((b) => new RegExp(`^${escapeRegex(b)}$`, "i")) } });
  const providers = toList(query.gatewayProvider);
  if (providers.length) and.push({ provider: { $in: providers } });

  const currency = query.currency;
  if (!isAny(currency)) and.push({ currency: String(currency).toUpperCase() });

  if (toList(query.buyerType).length === 1) {
    and.push(
      query.buyerType === "company" ? { module: "SUBSCRIPTION" } : { module: { $ne: "SUBSCRIPTION" } },
    );
  }

  // Money ranges (EUR in, cents stored). Superadmin-only ones are ignored for organizers.
  const ranges = [
    rangeClause("grossCents", query, "grossMin", "grossMax"),
    rangeClause("organizerNetCents", query, "organizerNetMin", "organizerNetMax"),
    rangeClause("tipAmountCents", query, "tipMin", "tipMax"),
    ...(scope.isSuperAdmin
      ? [
          rangeClause("pleisNetCents", query, "pleisNetMin", "pleisNetMax"),
          rangeClause("serviceFeeCents", query, "serviceFeeMin", "serviceFeeMax"),
          rangeClause("gatewayCostCents", query, "gatewayCostMin", "gatewayCostMax"),
        ]
      : []),
  ].filter(Boolean);
  and.push(...ranges);
  const cMin = query.commissionRateMin !== undefined && query.commissionRateMin !== "" ? Number(query.commissionRateMin) / 100 : null;
  const cMax = query.commissionRateMax !== undefined && query.commissionRateMax !== "" ? Number(query.commissionRateMax) / 100 : null;
  if (Number.isFinite(cMin) || Number.isFinite(cMax)) {
    const r = {};
    if (Number.isFinite(cMin)) r.$gte = cMin;
    if (Number.isFinite(cMax)) r.$lte = cMax;
    and.push({ "rates.commission": r });
  }
  if (scope.isSuperAdmin) {
    const neg = triState(query.negativePleisNet);
    if (neg === true) and.push({ pleisNetCents: { $lt: 0 } });
    if (neg === false) and.push({ pleisNetCents: { $gte: 0 } });
  }

  const roles = toList(query.invoiceRole).filter((r) => scope.isSuperAdmin || !["ticketing_service_fee", "cancel_fee"].includes(r));
  if (roles.length) {
    const kinds = roles.flatMap((r) => INVOICE_ROLE_KINDS[r] || [r]);
    const ids = await orderIdsWithDocuments({ invoiceKinds: kinds });
    and.push({ orderId: { $in: ids } });
  }

  // Range on the chosen basis; inclusive both ends. A row whose basis column
  // is null is outside any bounded range (Filters v5 §2.3).
  const from = parseDate(query.from || query.startDate);
  const to = parseDate(query.to || query.endDate);
  let basisField = DATE_BASIS_FIELD[query.dateBasis] || "capturedAt";
  if (query.dateBasis === "document_generated_at") {
    basisField = "capturedAt"; // sort key; the range runs on the documents
    if (from || to) and.push({ orderId: { $in: await orderIdsWithDocuments({ from, to }) } });
  } else if (from || to) {
    const range = {};
    if (from) range.$gte = from;
    if (to) range.$lte = to;
    and.push({ [basisField]: range });
  }

  // Search (#4): transaction id, order reference, reservation id (RSV-…),
  // ticket id (TBK-…), invoice number, confirmation number, refund number,
  // customer name / email.
  const terms = [query.keyword, query.search, query.transactionId, query.customer, query.email]
    .map((v) => String(v || "").trim())
    .filter(Boolean);
  const MenuOrders = require("@OrdersModel");
  const { UserReservations } = require("@UserReservationsModel");
  const { TicketingBookings } = require("@TicketingBookingsModel");
  const PaymentConfirmation = require("../../../fiscalDocuments/models/PaymentConfirmation.model");
  const BillkoInvoice = require("../../../fiscalDocuments/models/BillkoInvoice.model");
  for (const keyword of terms) {
    const rx = new RegExp(escapeRegex(keyword), "i");
    const or = [
      { providerTransactionId: rx },
      { confirmationNumber: rx },
      { "refund.number": rx },
      { entryKey: rx },
    ];
    if (ObjectId.isValid(keyword)) {
      or.push({ orderId: new ObjectId(keyword) }, { _id: new ObjectId(keyword) });
    }
    const [orders, reservations, tickets, users, confs, invs] = await Promise.all([
      MenuOrders.find({ orderNumber: rx }).select("_id").limit(200).lean(),
      // The ID the Reservations page shows (bookingId); the ledger row holds the reservation id.
      UserReservations.find({ bookingId: rx }).select("_id").limit(200).lean(),
      // The ID the Ticketing page shows (ticketBookingId); the ledger row holds the ticket order id.
      TicketingBookings.find({ ticketBookingId: rx }).select("order").limit(200).lean(),
      mongoose
        .model("User")
        .find({ $or: [{ email: rx }, { firstName: rx }, { lastName: rx }, { username: rx }] })
        .select("_id")
        .limit(500)
        .lean(),
      PaymentConfirmation.find({ confirmationNumber: rx }).select("orderId").limit(200).lean(),
      BillkoInvoice.find({ invoiceNumber: rx }).select("orderId").limit(200).lean(),
    ]);
    const orderIds = [
      ...orders.map((o) => o._id),
      ...reservations.map((r) => r._id),
      ...tickets.map((t) => t.order),
      ...confs.map((c) => c.orderId),
      ...invs.map((i) => i.orderId),
    ].filter(Boolean);
    if (orderIds.length) or.push({ orderId: { $in: orderIds } });
    if (users.length) or.push({ user: { $in: users.map((u) => u._id) } });
    and.push({ $or: or });
  }

  return { match: and.length ? { $and: and } : {}, basisField };
}

/* ---------------------------------------------------------------- context */

async function loadContexts(entries) {
  const idsOf = (module) =>
    entries.filter((e) => e.module === module).map((e) => e.orderId);
  const orderIds = entries.map((e) => e.orderId).filter(Boolean);
  const userIds = [...new Set(entries.map((e) => String(e.user || "")).filter(Boolean))];
  const orgIds = [...new Set(entries.map((e) => String(e.organization || "")).filter(Boolean))];
  const companyIds = [...new Set(entries.map((e) => String(e.companyOrganizer || "")).filter(Boolean))];

  const MenuOrders = require("@OrdersModel");
  const { TicketingOrders } = require("@TicketingOrdersModel");
  const { UserReservations } = require("@UserReservationsModel");
  const PaymentConfirmation = require("../../../fiscalDocuments/models/PaymentConfirmation.model");
  const BillkoInvoice = require("../../../fiscalDocuments/models/BillkoInvoice.model");
  const WebhookEvent = require("../../paymentsWebhook/repositories/WebhookTransactionsEvent.model");

  const [menu, tickets, reservations, users, orgs, companies, confirmations, invoices, attempts] =
    await Promise.all([
      MenuOrders.find({ _id: { $in: idsOf("ORDERING") } })
        .select(
          "orderNumber paymentMethod paymentMethodLabel paymentComposition priceBreakdown totalPrice tableNumber paymentStatus editHistory items combos manualPaymentStatus pickupType deliveryOption status paidAt",
        )
        .lean(),
      TicketingOrders.find({ _id: { $in: idsOf("TICKETING") } })
        .select("orderPricing event paymentDetails ticketsPurchased")
        .lean(),
      UserReservations.find({ _id: { $in: idsOf("RESERVATION") } })
        .select(
          "reservationType amount paymentDetails voucher timingSlots status bookingId partySize numberOfTables occasion firstName lastName email phoneNumber notes checkInRecord noShowRecord priceBreakDown createdAt",
        )
        .lean(),
      mongoose.model("User").find({ _id: { $in: userIds } }).select("firstName lastName username email").lean(),
      mongoose.model("Organizations").find({ _id: { $in: orgIds } }).select("basicInfo.name").lean(),
      mongoose
        .model("User")
        .find({ _id: { $in: companyIds } })
        .select("companyDetails.name companyDetails.oib companyDetails.email firstName lastName email")
        .lean(),
      PaymentConfirmation.find({ orderId: { $in: orderIds } })
        .select("confirmationNumber orderId status cancelsConfirmationId createdAt")
        .lean(),
      BillkoInvoice.find({ orderId: { $in: orderIds } })
        .select("orderId kind invoiceNumber status fiscalizationNumber seller createdAt")
        .lean(),
      WebhookEvent.find({ orderNumber: { $in: orderIds } })
        .select("orderNumber paymentStatus transactionId paymentMethod createdAt")
        .sort({ createdAt: 1 })
        .lean(),
    ]);

  const eventIds = tickets.map((t) => t.event).filter(Boolean);
  const typeIds = reservations.map((r) => r.reservationType).filter(Boolean);
  const occasionIds = reservations.map((r) => r.occasion).filter(Boolean);
  const ticketOrderIds = tickets.map((t) => t._id);
  const { TicketingBookings } = require("@TicketingBookingsModel");
  const [events, types, bookings, occasions] = await Promise.all([
    eventIds.length
      ? mongoose.model("Event").find({ _id: { $in: eventIds } }).select("basicInfo.title schedule").lean()
      : [],
    typeIds.length && mongoose.models.ReservationType
      ? mongoose.models.ReservationType.find({ _id: { $in: typeIds } }).lean()
      : [],
    // Q&A-5 #18: the tickets of a ticketing transaction (ticket_log).
    ticketOrderIds.length
      ? TicketingBookings.find({ order: { $in: ticketOrderIds } })
          .select(
            "order user ticketBookingId status isFastTrack pricingPhase ticket.snapshot.title ticket.snapshot.price ticket.snapshot.taxPercentage ticket.snapshot.taxRateLabel ticket.snapshot.resaleProtection checkInHistory transferHistory refund createdAt",
          )
          .sort({ createdAt: 1 })
          .lean()
      : [],
    occasionIds.length && mongoose.models.Occasion
      ? mongoose.models.Occasion.find({ _id: { $in: occasionIds } }).select("name").lean()
      : [],
  ]);
  // Ticket holders who are not the buyer.
  const holderIds = [...new Set(bookings.map((b) => String(b.user || "")).filter((id) => id && !userIds.includes(id)))];
  if (holderIds.length) {
    users.push(...(await mongoose.model("User").find({ _id: { $in: holderIds } }).select("firstName lastName username email").lean()));
  }

  const byId = (rows) => new Map(rows.map((r) => [String(r._id), r]));
  const groupBy = (rows, key) => {
    const map = new Map();
    for (const r of rows) {
      const k = String(r[key]);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(r);
    }
    return map;
  };

  return {
    menu: byId(menu),
    tickets: byId(tickets),
    reservations: byId(reservations),
    users: byId(users),
    orgs: byId(orgs),
    companies: byId(companies),
    events: byId(events),
    types: byId(types),
    occasions: byId(occasions),
    bookings: groupBy(bookings, "order"),
    confirmations: groupBy(confirmations, "orderId"),
    invoices: groupBy(invoices, "orderId"),
    attempts: groupBy(attempts, "orderNumber"),
  };
}

/* ------------------------------------------------------------------ split */

/**
 * Stored v17 split, or (row not backfilled yet) the same fee model run now with
 * today's rates. `computed: true` tells the UI the numbers are provisional.
 */
async function splitOf(entry, ratesCache) {
  const stored = storedSplit(entry);
  if (stored) return stored;
  // Per module and Company: a Company may have its own rates.
  const key = `${entry.module}:${entry.companyOrganizer || ""}`;
  if (!ratesCache.has(key)) ratesCache.set(key, await resolveRates({ module: entry.module, companyId: entry.companyOrganizer || null }));
  const rates = ratesCache.get(key);
  const amount = Math.round(Number(entry.amountCents) || 0);
  const tip = Math.round(Number(entry.tipAmountCents) || 0);
  let s;
  if (entry.module === "ORDERING") {
    s = feeModel.orderingPurchase({ grossCents: amount - tip, tipCents: tip, offApp: entry.paymentChannel === "offapp", rates });
  } else if (entry.module === "TICKETING") {
    s = feeModel.ticketingPurchase({ ticketPriceCents: amount, serviceFeeCents: 0, rates });
  } else if (entry.module === "RESERVATION") {
    // Not backfilled yet, so written before 16.12.2026: no commission on the row (it is folded in for display).
    s = feeModel.reservationPurchase({ prepaidCents: amount, rates, commissionOnPurchase: false });
  } else {
    s = feeModel.subscriptionPayment({ amountCents: amount, rates });
  }
  return { ...s, tipCents: s.tipCents, module: entry.module, receivedCents: amount, computed: true };
}


/* ---------------------------------------------------------------- content */
// What the transaction bought (prototype v12.8 contentSection; Q&A-5 #18–#20).

const eur2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

const COMMISSION_SOURCE = {
  checkin: "Check-in",
  auto_checkin: "Automatic check-in 48 hours after the slot ended",
  no_show: "No-show",
  refunded: "Refund of the prepayment · the commission is given back",
};

function orderContentOf(entry, ctx) {
  const order = ctx.menu.get(String(entry.orderId));
  if (!order) return undefined;
  const items = (order.items || []).map((it) => {
    const snap = it.menuItemSnapShot || {};
    const quantity = Number(it.quantity) || 0;
    const unitPrice = Number(it.unitFinalPrice ?? it.unitPrice ?? snap.basePrice ?? 0);
    return {
      name: snap.title || "Item",
      quantity,
      unitPrice: eur2(unitPrice),
      lineTotal: eur2(it.finalPrice ?? unitPrice * quantity),
      vat: snap.taxPercent != null ? `${snap.taxPercent} %` : undefined,
      delivered: Boolean(it.isdelivered),
    };
  });
  const combos = (order.combos || []).map((c) => ({
    name: c.comboSnapShot?.name || c.name || "Combo",
    quantity: Number(c.quantity) || 1,
    lineTotal: eur2(c.finalPrice || 0),
    items: (c.items || []).map((x) => x.menuItemSnapShot?.title || x.name).filter(Boolean),
  }));
  const pb = order.priceBreakdown || {};
  const subtotal = items.reduce((a, i) => a + i.lineTotal, 0) + combos.reduce((a, c) => a + c.lineTotal, 0);
  return {
    orderNumber: order.orderNumber || undefined,
    status: order.status || undefined,
    delivery: order.pickupType || undefined,
    table: order.tableNumber || undefined,
    items,
    combos,
    subtotal: eur2(subtotal),
    tip: eur2(pb.tip || 0) || undefined,
    voucher: eur2(pb.voucherDiscount || 0) || undefined,
    total: eur2(order.totalPrice || 0),
    paidAt: zagrebShort(order.paidAt) || undefined,
  };
}

function ticketsOf(entry, ctx) {
  const id = String(entry.orderId);
  const order = ctx.tickets.get(id);
  const list = ctx.bookings.get(id) || [];
  // orderPricing.taxAmount is the service fee of the whole order.
  const serviceFeeEach = list.length ? Number(order?.orderPricing?.taxAmount || 0) / list.length : 0;
  return list.map((b) => {
    const snap = b.ticket?.snapshot || {};
    const holder = ctx.users.get(String(b.user));
    const transfers = (b.transferHistory || []).length;
    const scans = (b.checkInHistory || []).length;
    return {
      // The booking code is not unique (copied bookings keep it); id always is.
      id: String(b._id),
      code: b.ticketBookingId || String(b._id),
      name: snap.title || "Ticket",
      status: b.refund?.refundedAt ? "refunded" : b.status || "valid",
      price: eur2(snap.price || 0),
      serviceFee: eur2(serviceFeeEach),
      vat: snap.taxPercentage != null ? `${snap.taxPercentage} %${snap.taxRateLabel ? ` · ${snap.taxRateLabel}` : ""}` : "",
      holder: holder ? fullName(holder) || holder.email || "" : "",
      ownership: transfers ? `Transferred ${transfers}×` : "Original buyer",
      scans: scans ? `${scans}` : "Not scanned",
      resaleProtection: snap.resaleProtection || "none",
    };
  });
}

function reservationContentOf(entry, ctx) {
  const r = ctx.reservations.get(String(entry.orderId));
  if (!r) return undefined;
  const type = ctx.types.get(String(r.reservationType));
  const occasion = ctx.occasions.get(String(r.occasion));
  const start = r.timingSlots?.dateTimeSlots?.[0]?.timeSlots?.[0]?.startTime;
  const v = r.voucher || {};
  const initial = Number(v.discountAmount || 0);
  const used = Number(v.usedAmount || 0);
  const phone = r.phoneNumber?.number ? `${r.phoneNumber.code || ""} ${r.phoneNumber.number}`.trim() : "";
  return {
    bookingId: r.bookingId || undefined,
    type: type?.name || type?.title || undefined,
    venue: ctx.orgs.get(String(entry.organization))?.basicInfo?.name || undefined,
    arrival: zagrebShort(start) || undefined,
    guests: r.partySize ?? undefined,
    tables: r.numberOfTables ?? undefined,
    occasion: occasion?.name || undefined,
    notes: r.notes || undefined,
    contact: [`${r.firstName || ""} ${r.lastName || ""}`.trim(), r.email, phone].filter(Boolean).join(" · ") || undefined,
    status: r.status || undefined,
    prepaid: eur2(r.priceBreakDown?.reservationFinalAmount ?? r.amount ?? 0),
    freeCancellationUntil: zagrebShort(entry.freeCancelUntil) || undefined,
    checkedIn: zagrebShort(r.checkInRecord?.at) || undefined,
    noShow: zagrebShort(r.noShowRecord?.at) || undefined,
    voucher: v.code
      ? {
          code: v.code,
          status: v.status || undefined,
          // A cancelled / refunded voucher has nothing left to spend.
          balance: ["cancelled", "refunded", "expired"].includes(String(v.status)) ? 0 : eur2(initial - used),
          initial: eur2(initial),
          used: eur2(used),
        }
      : undefined,
  };
}

/** Commission / penalty / carry row: nothing captured, the organizer is charged. */
function costRowOf(entry, split) {
  const type = entry.transactionType;
  const amount = centsToEuro(split.commissionCents ?? -(split.organizerNetCents || 0));
  if (type === "reservation_commission") {
    const kind = String(entry.notes || "").split("·").pop().trim();
    return {
      title: "Reservation commission · its own row",
      lines: [
        ["Arises at", COMMISSION_SOURCE[kind] || "Check-in, automatic check-in or no-show"],
        ["Amount", `€${amount.toFixed(2)} · min( max( rate × prepaid, floor ), cap )`],
        ["Payout", `Nothing captured · organizer net ${fmtSigned(split.organizerNetCents)} · deducted from the organizer’s position`],
        ["Document", "None for this row · billed on the monthly commission eRačun"],
      ],
    };
  }
  if (type === "reservation_cancel_penalty") {
    return {
      title: "Penalty · Naknada za otkaz potvrđene rezervacije",
      lines: [
        ["Why", "The organizer cancelled a confirmed reservation"],
        ["Amount", `€${amount.toFixed(2)} · three times the commission the reservation would carry`],
        ["Payout", `Eligible at once · organizer net ${fmtSigned(split.organizerNetCents)}`],
        ["Document", "None for this row · line FEE-RES-CANCEL on the monthly commission eRačun"],
      ],
    };
  }
  return {
    title: "Carry row · balance_carry",
    lines: [
      ["Amount", `${fmtSigned(split.organizerNetCents)} · the negative position carried from a statement`],
      ["Document", "Never fiscalized: it moves a balance, not a fee"],
    ],
  };
}

const fmtSigned = (cents) => `${Number(cents) < 0 ? "−" : ""}${fmtEur(cents)}`;

/** Refund · reverse row, never an edit of the original (prototype v12.8 refundDetailSection). */
function reverseOf(entry, split, isSuperAdmin) {
  const { p2, retained } = refundFeesOf(entry);
  const r = entry.refund || {};
  const { REASONS } = require("../../refunds/reasonCodes");
  return {
    reversesEntryId: entry.linkedEntryId ? String(entry.linkedEntryId) : null,
    refundNumber: r.number || null,
    reason: r.reasonCode ? REASONS[r.reasonCode]?.en || r.reasonCode.replaceAll("_", " ") : null,
    note: r.note || undefined,
    cause: r.causedBy || null,
    channel: r.channel || null,
    partRefunded: centsToEuro(r.baseCents),
    refundedToGuest: centsToEuro(-(split.capturedCents ?? split.grossCents ?? 0)),
    voucherReleased: r.voucherReleasedCents ? centsToEuro(r.voucherReleasedCents) : undefined,
    cancelFee: retained ? centsToEuro(retained) : undefined,
    refundProcessingFee: p2 ? centsToEuro(p2) : undefined,
    commissionReturned: centsToEuro(-(split.commissionCents || 0)),
    // The Monri fee on the refund is a Pleis cost: superadmin only (Filters v5 §2.5).
    gatewayCost: isSuperAdmin ? centsToEuro(split.gatewayCostCents || 0) : undefined,
    organizerNet: centsToEuro(split.organizerNetCents),
    status: entry.status || null,
  };
}

/* -------------------------------------------------------------------- row */

function paymentOf(entry, ctx) {
  const card =
    entry.cardLast4 || entry.cardBrand
      ? `${entry.cardBrand ? entry.cardBrand.toUpperCase() : "Card"} •••• ${entry.cardLast4 || ""}`.trim()
      : undefined;
  if (entry.module === "ORDERING") {
    const order = ctx.menu.get(String(entry.orderId));
    const voucher = Number(order?.priceBreakdown?.voucherDiscount || 0);
    const method = order?.paymentMethod || entry.paymentMethod;
    const label =
      order?.paymentMethodLabel ||
      buildPaymentMethodLabel({ paymentMethod: method, voucherAmount: voucher });
    const composition =
      order?.paymentComposition?.length
        ? order.paymentComposition
        : [
            ...(voucher > 0 ? [{ type: "voucher", amount: voucher }] : []),
            ...(method !== "voucher" && Number(order?.totalPrice || 0) > 0
              ? [{ type: method, amount: Number(order.totalPrice) }]
              : []),
          ];
    const staff = order?.manualPaymentStatus?.byName
      ? `${order.manualPaymentStatus.byName}${order.manualPaymentStatus.via ? ` · ${order.manualPaymentStatus.via}` : ""}`
      : undefined;
    return { label, subNote: card || staff, composition };
  }
  const method = entry.paymentMethod || "card";
  return { label: METHOD_LABEL[method] || method, subNote: card, composition: [] };
}

function descriptionOf(entry, ctx) {
  const id = String(entry.orderId);
  if (entry.module === "ORDERING") {
    const o = ctx.menu.get(id);
    const items = (o?.items || []).length;
    return [o?.orderNumber ? `Order ${o.orderNumber}` : "Order", items ? `${items} item${items === 1 ? "" : "s"}` : null, o?.tableNumber ? `Table ${o.tableNumber}` : null]
      .filter(Boolean)
      .join(" · ");
  }
  if (entry.module === "TICKETING") {
    const t = ctx.tickets.get(id);
    const ev = ctx.events.get(String(t?.event));
    return [ev?.basicInfo?.title || "Tickets", t?.ticketsPurchased ? `${t.ticketsPurchased}× ticket` : null].filter(Boolean).join(" · ");
  }
  if (entry.module === "RESERVATION") {
    const r = ctx.reservations.get(id);
    const type = ctx.types.get(String(r?.reservationType));
    const slot = r?.timingSlots?.dateTimeSlots?.[0]?.timeSlots?.[0]?.startTime;
    return [type?.title || type?.name || "Reservation prepayment", slot ? zagrebShort(slot) : null].filter(Boolean).join(" · ");
  }
  return "Subscription payment";
}

function referenceOf(entry, ctx) {
  if (entry.module === "ORDERING") {
    return ctx.menu.get(String(entry.orderId))?.orderNumber || String(entry.orderId);
  }
  return String(entry.orderId || entry._id);
}

function documentsOf(entry, ctx, isSuperAdmin) {
  const docs = [];
  for (const c of ctx.confirmations.get(String(entry.orderId)) || []) {
    docs.push({
      code: c.cancelsConfirmationId ? "STORNO" : "CONF",
      label: `${c.cancelsConfirmationId ? "Cancellation confirmation" : "Payment confirmation"} ${c.confirmationNumber}`,
      subtitle: c.confirmationNumber,
      number: c.confirmationNumber,
      status: c.status,
    });
  }
  for (const inv of ctx.invoices.get(String(entry.orderId)) || []) {
    if (!isSuperAdmin && SA_ONLY_INVOICE_KINDS.has(inv.kind)) continue;
    const label =
      inv.kind === "commission"
        ? "Commission eRačun"
        : inv.kind === "service_fee"
          ? "Service fee invoice"
          : inv.kind === "cancel_fee"
            ? "Cancel fee invoice"
            : inv.kind === "refund_storno" || inv.kind === "ticket_storno"
              ? "Storno invoice"
              : inv.kind === "ticket_correction"
                ? "Correction invoice"
                : inv.kind === "subscription_refund"
                  ? "Subscription refund invoice"
                  : "Invoice";
    const isRefundDoc = ["refund_storno", "ticket_storno", "ticket_correction", "subscription_refund"].includes(inv.kind);
    docs.push({
      code: inv.kind === "commission" ? "ERACUN" : isRefundDoc ? "STORNO" : "INV",
      label: [label, inv.invoiceNumber].filter(Boolean).join(" "),
      subtitle: inv.invoiceNumber || inv.status,
      number: inv.invoiceNumber || null,
      // View / Download: GET …/fiscal-documents/invoices/:id
      id: String(inv._id),
      kind: inv.kind,
      status: inv.status,
    });
  }
  return docs;
}

function settlementNoteOf(entry, now = new Date()) {
  const track = entry.paymentChannel === "offapp" ? "offapp" : "payout";
  const eligible = entry.payoutEligibleAt ? new Date(entry.payoutEligibleAt) : null;
  switch (entry.payoutStatus) {
    case "HELD":
      if (entry.module === "RESERVATION") {
        return eligible
          ? `HELD — funds held until the free cancellation window closes ${zagrebShort(eligible)}`
          : "HELD — funds held until the free cancellation window closes";
      }
      return eligible ? `HELD — funds held until the event ends ${zagrebShort(eligible)}` : "HELD — funds held until the event ends";
    case "PAID":
      return `Settled ${zagrebShort(entry.payoutPaidAt) || ""}${entry.statementId ? ` · ${entry.statementId}` : ""}`.trim();
    case "EXCLUDED":
      return `Excluded · ${EXCLUSION_LABEL[entry.exclusionReason] || entry.exclusionReason || "manual"}`;
    case "PENDING":
    default:
      if (entry.statementId) return `In statement ${entry.statementId}`;
      // Prototype v12.8: a refund before payout nets with its original in the same statement.
      if (isReverseType(entry.transactionType)) {
        return entry.refund?.number
          ? `${entry.refund.number} · nets with the original in the same statement`
          : "Nets with the original in the same statement";
      }
      if (track === "offapp") return "Off-app — commission deducted in the next statement";
      if (!eligible) {
        return entry.module === "ORDERING" ? "Waiting for delivery" : "Waiting for service completion";
      }
      if (eligible > now) return `Eligible from ${zagrebShort(eligible)}`;
      // Prototype v12.8: "Event ended 20/07 — eligible" (Q&A-5 #12).
      return entry.module === "TICKETING"
        ? `Event ended ${zagrebShort(eligible)} — eligible`
        : `Service completed ${zagrebShort(eligible)} — eligible`;
  }
}

function amountNoteOf(split) {
  const parts = [];
  if (split.serviceFeeCents) parts.push(`incl. service fee ${fmtEur(split.serviceFeeCents)}`);
  if (split.tipCents) parts.push(`+ tip ${fmtEur(split.tipCents)}`);
  if (split.voucherAppliedCents) parts.push(`voucher −${fmtEur(split.voucherAppliedCents)}`);
  if (split.capturedCents != null && split.capturedCents !== split.grossCents && !split.serviceFeeCents) {
    parts.push(`captured ${fmtEur(split.capturedCents)}`);
  }
  return parts.join(" · ") || undefined;
}

function buildRow(entry, ctx, storedSplitOfRow, isSuperAdmin) {
  const id = String(entry.orderId || "");
  // Reservation payment / refund: shown with the commission (and penalty) folded in.
  const resInfo = entry.module === "RESERVATION" ? ctx.reservationDisplay?.get(id) : null;
  const resDelta = reservationDeltaOf(entry, resInfo);
  const split = resDelta
    ? {
        ...storedSplitOfRow,
        commissionCents: intCents(storedSplitOfRow.commissionCents) + resDelta.commission,
        organizerNetCents: intCents(storedSplitOfRow.organizerNetCents) + resDelta.organizer,
        pleisNetCents: intCents(storedSplitOfRow.pleisNetCents) + resDelta.pleis,
      }
    : storedSplitOfRow;
  const penaltyCents = resDelta?.penalty || 0;
  const user = ctx.users.get(String(entry.user));
  const org = ctx.orgs.get(String(entry.organization));
  const company = ctx.companies.get(String(entry.companyOrganizer));
  const companyName = company?.companyDetails?.name || fullName(company) || null;
  const payment = paymentOf(entry, ctx);
  const transactionType = entry.transactionType || PURCHASE_TYPE[entry.module] || null;
  const isCost = COST_ROW_TYPES.has(transactionType);
  const isReverse = isReverseType(transactionType);
  // A commission / penalty row shares the reservation's orderId but has no
  // document of its own (Q&A-5 #14): the reservation's confirmation is not its.
  const documents = isCost ? [] : documentsOf(entry, ctx, isSuperAdmin);
  // The stored status can lag behind a document issued later (Q&A-5 #14).
  const documentStatus =
    isCost
      ? entry.documentStatus || "NONE"
      : documents.length && (!entry.documentStatus || ["NONE", "PENDING"].includes(entry.documentStatus))
        ? "GENERATED"
        : entry.documentStatus || "PENDING";
  const track = entry.paymentChannel === "offapp" ? "offapp" : "payout";
  const editCount = ctx.menu.get(id)?.editHistory?.length || 0;
  // Subscriptions are bought by the Company, not by a person (Q&A-5 #17).
  const isSubscription = entry.module === "SUBSCRIPTION";
  const buyerName = isSubscription ? companyName || fullName(user) || "" : fullName(user);
  const buyerEmail = isSubscription ? company?.companyDetails?.email || company?.email || user?.email || "" : user?.email || "";

  const gross = split.grossCents != null ? split.grossCents : split.receivedCents;
  const commissioned = entry.module !== "SUBSCRIPTION";
  // A reservation payment / refund shows the rate of its commission (see reservationDisplayOf).
  const isResMoneyRow = entry.module === "RESERVATION" && !isCost;
  const resCommissionShown = isResMoneyRow && intCents(split.commissionCents) !== 0;
  const commissionRate = !commissioned
    ? null
    : isResMoneyRow
      ? resCommissionShown
        ? ratePct(resInfo?.rate ?? split.rates?.commission)
        : null
      : ratePct(split.rates?.commission);
  const processingRate = ratePct(split.rates?.processing);
  const refundedCents = Math.round(Number(entry.refundedBaseCents) || 0);
  const status =
    entry.status === "refunded" || (refundedCents > 0 && refundedCents >= (split.capturedCents || 0))
      ? "refunded"
      : entry.status || "completed";

  let event;
  if (entry.module === "TICKETING") {
    const t = ctx.tickets.get(id);
    const ev = ctx.events.get(String(t?.event));
    if (ev) {
      event = {
        name: ev.basicInfo?.title || "Event",
        venue: org?.basicInfo?.name || "",
        startsAt: zagrebShort(ev.schedule?.startDateTime) || "",
        endsAt: zagrebShort(ev.schedule?.endDateTime) || "",
        tickets: ticketsOf(entry, ctx),
      };
    }
  }

  const row = {
    id: String(entry._id),
    ledgerEntryId: String(entry._id),
    orderId: id || null,
    transactionType,
    transactionId: entry.providerTransactionId || entry.confirmationNumber || String(entry._id),
    reference: referenceOf(entry, ctx),
    user: user || (isSubscription && company) ? { name: buyerName, email: buyerEmail } : null,
    // A subscription covers the whole Company, not one organization.
    organization: org?.basicInfo?.name || (isSubscription ? "—" : null),
    company: isSuperAdmin ? companyName : undefined,
    category: MODULE_CATEGORY[entry.module] || "ordering",
    subtype: transactionType,
    description: isCost
      ? [transactionType === "reservation_commission" ? "Reservation commission" : transactionType === "reservation_cancel_penalty" ? "Reservation cancel penalty" : "Balance carry", descriptionOf(entry, ctx)]
          .filter(Boolean)
          .join(" · ")
      : descriptionOf(entry, ctx),
    status,
    amount: centsToEuro(gross),
    amountNote: amountNoteOf(split),
    capturedAmount: centsToEuro(split.capturedCents),
    tipAmount: centsToEuro(split.tipCents || 0),
    voucherAmount: centsToEuro(split.voucherAppliedCents || 0),
    commissionRate,
    commissionAmount: commissioned ? centsToEuro(split.commissionCents) : null,
    processingFeeAmount: centsToEuro(
      (split.processingFeeCents || 0) +
        (entry.refund?.causedBy === "organizer" ? Math.round(Number(entry.refund?.processingFeeCents) || 0) : 0),
    ),
    organizerNet: commissioned ? centsToEuro(split.organizerNetCents) : null,
    penaltyAmount: penaltyCents ? centsToEuro(penaltyCents) : undefined,
    refundedAmount: centsToEuro(refundedCents),
    refundCause: entry.refund?.causedBy || null,
    refundReason: entry.refund?.reasonCode || null,
    refundNumber: entry.refund?.number || null,
    linkedEntryId: entry.linkedEntryId ? String(entry.linkedEntryId) : null,
    paymentMethod: payment.label,
    paymentSubNote: payment.subNote,
    paymentChannel: entry.paymentChannel || "pleis",
    settlementStatus: entry.payoutStatus || null,
    settlementNote: settlementNoteOf(entry),
    fiscalizationStatus: entry.fiscalizationStatus || null,
    documentStatus,
    documents: documents.map((d) => d.code),
    capturedAt: entry.capturedAt ? new Date(entry.capturedAt).toISOString() : null,
    createdAt: entry.createdAt ? new Date(entry.createdAt).toISOString() : null,
    dates: {
      created_at: entry.createdAt ? new Date(entry.createdAt).toISOString() : undefined,
      updated_at: entry.updatedAt ? new Date(entry.updatedAt).toISOString() : undefined,
      payout_eligible_at: entry.payoutEligibleAt ? new Date(entry.payoutEligibleAt).toISOString() : undefined,
      settled_at: entry.payoutPaidAt ? new Date(entry.payoutPaidAt).toISOString() : undefined,
      fiscalized_at: entry.fiscalizedAt ? new Date(entry.fiscalizedAt).toISOString() : undefined,
      excluded_at: entry.excludedAt ? new Date(entry.excludedAt).toISOString() : undefined,
    },
    edited: editCount > 0,
    splitProvisional: Boolean(split.computed),
    event,
    billing: {
      type: isSubscription ? "Company" : "Person",
      name: buyerName || undefined,
      oib: isSubscription ? company?.companyDetails?.oib || undefined : undefined,
      address: "",
      language: "",
      source: entry.module === "SUBSCRIPTION" ? "Subscription" : "Direct purchase",
    },
    detail: {
      moneySplit: {
        gross: centsToEuro(gross),
        commissionRate,
        commissionAmount: commissioned ? centsToEuro(split.commissionCents) : null,
        organizerNet: commissioned ? centsToEuro(split.organizerNetCents) : null,
        ...(split.processingFeeCents
          ? { processingFeeAmount: centsToEuro(split.processingFeeCents), processingFeeRate: processingRate }
          : {}),
        ...(split.tipCents ? { tipAmount: centsToEuro(split.tipCents) } : {}),
        ...(split.voucherAppliedCents ? { voucherAmount: centsToEuro(split.voucherAppliedCents) } : {}),
        capturedAmount: centsToEuro(split.capturedCents),
        // Reverse row (Payout v16 §2.4, prototype v12.8): P2 charged to the organizer,
        // or both processing fees kept from the guest as the cancel fee.
        ...(entry.refund?.causedBy === "organizer" && entry.refund?.processingFeeCents
          ? { refundProcessingFeeAmount: centsToEuro(entry.refund.processingFeeCents) }
          : {}),
        ...(entry.refund?.causedBy === "guest" && entry.refund?.guestRetainedCents
          ? { cancelFeeAmount: centsToEuro(entry.refund.guestRetainedCents) }
          : {}),
        // Reservation: the commission's floor and cap, and the organizer's cancel penalty.
        ...(resCommissionShown
          ? {
              commissionFloor: (resInfo?.floorCents ?? split.rates?.floorCents) ? centsToEuro(resInfo?.floorCents ?? split.rates?.floorCents) : null,
              commissionCap: (resInfo?.capCents ?? split.rates?.capCents) ? centsToEuro(resInfo?.capCents ?? split.rates?.capCents) : null,
            }
          : {}),
        ...(penaltyCents ? { penaltyAmount: centsToEuro(penaltyCents) } : {}),
      },
      paymentComposition: payment.composition,
      // What was bought, per module; the reverse row repeats it as "Refund · …".
      content: isCost
        ? { kind: "cost", ...costRowOf(entry, split) }
        : entry.module === "ORDERING"
          ? { kind: "order", ...(orderContentOf(entry, ctx) || {}) }
          : entry.module === "RESERVATION"
            ? { kind: "reservation", ...(reservationContentOf(entry, ctx) || {}) }
            : undefined,
      reverse: isReverse ? reverseOf(entry, split, isSuperAdmin) : undefined,
      parties: {
        buyer: {
          name: buyerName || "Guest",
          subtitle: [buyerEmail, isSubscription && company?.companyDetails?.oib ? `OIB ${company.companyDetails.oib}` : null]
            .filter(Boolean)
            .join(" · ") || "No account on file",
        },
        organizer: org || companyName
          ? { name: companyName || org?.basicInfo?.name || "", subtitle: org?.basicInfo?.name || "" }
          : undefined,
        pleis: { name: process.env.PLEIS_LEGAL_NAME || "Pleis", subtitle: track === "offapp" ? "Platform (did not collect)" : "Collector" },
      },
      settlement: {
        track,
        status: entry.payoutStatus || null,
        batch: entry.statementId || (entry.offAppBatchId ? `Off-app batch ${entry.offAppBatchId}` : "Not in a batch"),
        eligibility: settlementNoteOf(entry),
        payoutEligibleAt: entry.payoutEligibleAt ? new Date(entry.payoutEligibleAt).toISOString() : null,
        exclusionReason: entry.exclusionReason || null,
      },
      fiscalization: {
        status: entry.fiscalizationStatus || null,
        documentStatus,
        documents,
      },
      refund: {
        refundedAmount: centsToEuro(refundedCents),
        pendingAmount: centsToEuro(entry.refundPendingBaseCents || 0),
        causedBy: entry.refund?.causedBy || null,
        reasonCode: entry.refund?.reasonCode || null,
        number: entry.refund?.number || null,
        linkedEntryId: entry.linkedEntryId ? String(entry.linkedEntryId) : null,
      },
      paymentAttempts: (ctx.attempts.get(id) || []).map((a, i) => ({
        index: i + 1,
        status:
          a.paymentStatus === "paid" ? "succeeded" : a.paymentStatus === "refunded" ? "refunded" : "failed",
        detail: `${a.paymentStatus} · ${a.transactionId || "—"} · ${zagrebShort(a.createdAt)}`,
      })),
      editCount,
    },
  };

  // The service fee is paid by the guest: the organizer sees it too (only the gateway
  // cost and Pleis's own nets stay hidden from them).
  if (split.serviceFeeCents) row.detail.moneySplit.serviceFeeAmount = centsToEuro(split.serviceFeeCents);

  // Superadmin-only figures (Filters v5 §2.5; #8). Never attached for an organizer.
  if (isSuperAdmin) {
    // Pleis gross = commission + processing fee + service fee + P2 of an organizer-caused
    // refund + the cancel fee kept from the guest (+ a penalty, stored as its commission).
    // Prototype v12.8 pleisGross; Q&A-5 #16.
    const { p2, retained } = refundFeesOf(entry);
    const pleisGross = feeModel.pleisGrossCents(split) + p2 + retained + penaltyCents;
    row.pleisNet = centsToEuro(split.pleisNetCents);
    row.pleisGross = centsToEuro(pleisGross);
    row.serviceFee = centsToEuro(split.serviceFeeCents || 0);
    row.gatewayCost = centsToEuro(split.gatewayCostCents);
    // A cost Pleis bears, never below 0: shown as it is stored, without a minus.
    row.pleisNetNote = split.gatewayCostCents ? `gw cost ${fmtEur(split.gatewayCostCents)}` : undefined;
    const ms = row.detail.moneySplit;
    ms.pleisNet = row.pleisNet;
    ms.pleisGross = row.pleisGross;
    if (split.serviceFeeCents) ms.serviceFeeLabel = "Service fee · 100% Pleis, Tg4";
    if (split.gatewayCostCents || track === "payout") {
      ms.gatewayCostLabel = `Gateway cost · ${ratePct(split.rates?.gateway) ?? 0}%, Pleis cost`;
      ms.gatewayCostAmount = centsToEuro(split.gatewayCostCents);
    }
    ms.rateSource = split.rates?.source || null;
  } else {
    // Organizer: the processing fee is theirs to see; Pleis's own figures are not.
    delete row.company;
  }
  return row;
}

/* ---------------------------------------------------------------- public */

async function buildRows(entries, isSuperAdmin) {
  const ctx = await loadContexts(entries);
  ctx.reservationDisplay = await reservationDisplayOf(
    entries.filter((e) => [RES_PURCHASE, RES_REFUND].includes(resTypeOf(e))).map((e) => e.orderId),
  );
  const cache = new Map();
  const rows = [];
  for (const e of entries) rows.push(buildRow(e, ctx, await splitOf(e, cache), isSuperAdmin));
  return rows;
}

/** Tiles sum exactly the rows the filters show (prototype v12.8), from the stored split. */
async function summarize(match, isSuperAdmin) {
  const [agg] = await PaymentLedgerEntry.aggregate([
    { $match: match },
    {
      $group: {
        _id: null,
        count: { $sum: 1 },
        gross: { $sum: { $ifNull: ["$grossCents", "$amountCents"] } },
        // Total Amount (Q&A-5 #15, prototype v12.8): the positive amount of each
        // row plus its tip; refunds do not reduce it, failed rows do not count.
        totalAmount: {
          $sum: {
            $cond: [
              { $eq: ["$status", "failed"] },
              0,
              {
                $add: [
                  { $max: [0, { $ifNull: ["$grossCents", "$amountCents"] }] },
                  { $max: [0, { $ifNull: ["$tipAmountCents", 0] }] },
                ],
              },
            ],
          },
        },
        captured: { $sum: { $ifNull: ["$capturedCents", 0] } },
        commission: { $sum: { $ifNull: ["$commissionCents", 0] } },
        processing: { $sum: { $ifNull: ["$processingFeeCents", 0] } },
        // P2 of organizer-caused reverse rows: what the organizer pays for the refund.
        refundProcessing: {
          $sum: { $cond: [{ $eq: ["$refund.causedBy", "organizer"] }, { $ifNull: ["$refund.processingFeeCents", 0] }, 0] },
        },
        // Pleis gross tile (prototype v12.8): the payout track only, failed rows out.
        pleisGrossPayout: {
          $sum: {
            $cond: [
              { $or: [{ $eq: ["$paymentChannel", "offapp"] }, { $eq: ["$status", "failed"] }] },
              0,
              {
                $add: [
                  { $ifNull: ["$commissionCents", 0] },
                  { $ifNull: ["$processingFeeCents", 0] },
                  { $ifNull: ["$serviceFeeCents", 0] },
                  { $cond: [{ $eq: ["$refund.causedBy", "organizer"] }, { $ifNull: ["$refund.processingFeeCents", 0] }, 0] },
                  { $cond: [{ $eq: ["$refund.causedBy", "guest"] }, { $ifNull: ["$refund.guestRetainedCents", 0] }, 0] },
                ],
              },
            ],
          },
        },
        // Cancel fee kept from the guest on a guest-caused reverse row: Pleis revenue.
        guestRetained: {
          $sum: { $cond: [{ $eq: ["$refund.causedBy", "guest"] }, { $ifNull: ["$refund.guestRetainedCents", 0] }, 0] },
        },
        serviceFee: { $sum: { $ifNull: ["$serviceFeeCents", 0] } },
        gateway: { $sum: { $ifNull: ["$gatewayCostCents", 0] } },
        organizerNet: { $sum: { $ifNull: ["$organizerNetCents", 0] } },
        pleisNet: { $sum: { $ifNull: ["$pleisNetCents", 0] } },
        provisional: { $sum: { $cond: [{ $eq: [{ $ifNull: ["$organizerNetCents", null] }, null] }, 1, 0] } },
      },
    },
  ]);
  const t = agg || { count: 0, gross: 0, totalAmount: 0, captured: 0, commission: 0, processing: 0, refundProcessing: 0, guestRetained: 0, pleisGrossPayout: 0, serviceFee: 0, gateway: 0, organizerNet: 0, pleisNet: 0, provisional: 0 };
  // Reservation payments and refunds are shown with the commission and penalty
  // folded in (reservationDisplayOf): the tiles add up what the rows show.
  const resRows = await PaymentLedgerEntry.find({
    $and: [
      match,
      { module: "RESERVATION" },
      { $or: [{ transactionType: { $in: [RES_PURCHASE, RES_REFUND] } }, { transactionType: { $exists: false } }] },
    ],
  })
    .select("_id orderId module transactionType status paymentChannel commissionCents")
    .lean();
  if (resRows.length) {
    const display = await reservationDisplayOf(resRows.map((r) => r.orderId));
    for (const r of resRows) {
      const d = reservationDeltaOf(r, display.get(String(r.orderId)));
      if (!d) continue;
      // The penalty was counted with the commission while it was its own row.
      t.commission += d.commission + d.penalty;
      t.organizerNet += d.organizer;
      t.pleisNet += d.pleis;
      if (r.paymentChannel !== "offapp" && r.status !== "failed") t.pleisGrossPayout += d.commission + d.penalty;
    }
  }
  const out = {
    count: t.count,
    gross: centsToEuro(t.gross),
    totalAmount: centsToEuro(t.totalAmount),
    captured: centsToEuro(t.captured),
    commission: centsToEuro(t.commission),
    processingFee: centsToEuro(t.processing + t.refundProcessing),
    organizerNet: centsToEuro(t.organizerNet),
    provisionalRows: t.provisional,
  };
  if (isSuperAdmin) {
    out.pleisGross = centsToEuro(t.pleisGrossPayout);
    out.pleisNet = centsToEuro(t.pleisNet);
    out.serviceFee = centsToEuro(t.serviceFee);
    out.gatewayCost = centsToEuro(t.gateway);
  }
  return out;
}

/** Company / organization options for the Scope filter, limited to what the caller may see. */
async function facets(scope) {
  const { match } = await buildMatch(scope, {});
  const pairs = await PaymentLedgerEntry.aggregate([
    { $match: match },
    { $group: { _id: { company: "$companyOrganizer", organization: "$organization" } } },
  ]);
  const companyIds = [...new Set(pairs.map((p) => String(p._id.company || "")).filter(Boolean))];
  const orgIds = [...new Set(pairs.map((p) => String(p._id.organization || "")).filter(Boolean))];
  const [companies, orgs] = await Promise.all([
    scope.isSuperAdmin
      ? mongoose.model("User").find({ _id: { $in: companyIds } }).select("companyDetails.name firstName lastName").lean()
      : [],
    mongoose.model("Organizations").find({ _id: { $in: orgIds } }).select("basicInfo.name").lean(),
  ]);
  const orgName = new Map(orgs.map((o) => [String(o._id), o.basicInfo?.name || String(o._id)]));
  const out = {
    organizations: pairs
      .filter((p) => p._id.organization)
      .map((p) => ({
        value: String(p._id.organization),
        label: orgName.get(String(p._id.organization)) || String(p._id.organization),
        company: p._id.company ? String(p._id.company) : null,
      }))
      .filter((o, i, all) => all.findIndex((x) => x.value === o.value) === i)
      .sort((a, b) => a.label.localeCompare(b.label)),
  };
  if (scope.isSuperAdmin) {
    out.companies = companies
      .map((c) => ({ value: String(c._id), label: c.companyDetails?.name || fullName(c) || String(c._id) }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }
  return out;
}

async function listTransactions(scope, query = {}) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(query.limit, 10) || 25));
  const { match, basisField } = await buildMatch(scope, query);

  const [entries, total, stats] = await Promise.all([
    PaymentLedgerEntry.find(match)
      .sort({ [basisField]: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    PaymentLedgerEntry.countDocuments(match),
    summarize(match, scope.isSuperAdmin),
  ]);
  const rows = await buildRows(entries, scope.isSuperAdmin);
  const scopeOptions = String(query.facets || "") === "1" || page === 1 ? await facets(scope) : undefined;

  return {
    rows,
    stats,
    facets: scopeOptions,
    meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

async function getTransaction(scope, id) {
  if (!ObjectId.isValid(String(id))) return null;
  const { match } = await buildMatch(scope, {});
  const oid = new ObjectId(String(id));
  // A ledger row id, else an order id: its purchase row first (a reservation's
  // commission and penalty rows share the reservation's orderId).
  const entry =
    (await PaymentLedgerEntry.findOne({ $and: [match, { _id: oid }] }).lean()) ||
    (await PaymentLedgerEntry.findOne({
      $and: [match, { orderId: oid, transactionType: { $not: /_refund$|_commission$|_penalty$/ } }],
    }).lean()) ||
    (await PaymentLedgerEntry.findOne({ $and: [match, { orderId: oid }] }).lean());
  if (!entry) return null;
  const [row] = await buildRows([entry], scope.isSuperAdmin);
  // Linked rows (original ↔ reverse, prepayment ↔ commission / penalty).
  const linked = await PaymentLedgerEntry.find({
    $and: [
      match,
      { _id: { $ne: entry._id } },
      {
        $or: [
          { linkedEntryId: entry._id },
          ...(entry.linkedEntryId ? [{ _id: entry.linkedEntryId }] : []),
        ],
      },
    ],
  })
    .limit(50)
    .lean();
  const linkedFull = await buildRows(linked, scope.isSuperAdmin);
  row.detail.linkedRows = linkedFull.map((r) => ({
    id: r.id,
    transactionType: r.transactionType,
    amount: r.amount,
    organizerNet: r.organizerNet,
    status: r.status,
    capturedAt: r.capturedAt,
  }));
  // Q&A-5 #13: an original lists its reverse rows; a reverse row names what it reverses.
  row.detail.refunds = linkedFull
    .filter((r) => r.detail.reverse)
    .map((r) => ({
      id: r.id,
      refundNumber: r.detail.reverse.refundNumber,
      reason: r.detail.reverse.reason,
      cause: r.detail.reverse.cause,
      amount: r.amount,
      status: r.status,
      capturedAt: r.capturedAt,
    }));
  if (row.detail.reverse) {
    const original = linkedFull.find((r) => r.id === row.detail.reverse.reversesEntryId);
    if (original) {
      row.detail.reverse.reversesType = original.transactionType;
      row.detail.reverse.reversesAmount = original.capturedAmount ?? original.amount;
      row.detail.reverse.reversesStatus = original.status;
    }
  }
  return row;
}

const csvCell = (v) => {
  if (v === null || v === undefined) return "";
  let s = String(v);
  if (/^[=+@-]/.test(s) && !/^-?\d/.test(s)) s = `'${s}`; // spreadsheet formula guard
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const zagreb = (iso) =>
  iso ? new Date(iso).toLocaleString("sv-SE", { timeZone: "Europe/Zagreb" }).slice(0, 19) : "";
const money = (v) => (v === null || v === undefined ? "" : Number(v).toFixed(2));

// The period is shown as picked on the page: the browser sends its time zone (tz).
const exportTimeZone = (tz) => {
  try {
    if (tz) {
      new Intl.DateTimeFormat("en-GB", { timeZone: String(tz) });
      return String(tz);
    }
  } catch (_) { /* unknown zone */ }
  return "Europe/Zagreb";
};
const inZone = (d, tz) => (d ? new Date(d).toLocaleString("sv-SE", { timeZone: tz }).slice(0, 16) : "");
const exportPeriod = (query = {}) => {
  const tz = exportTimeZone(query.tz);
  const from = parseDate(query.from || query.startDate);
  const to = parseDate(query.to || query.endDate);
  return { tz, from: from && inZone(from, tz), to: to && inZone(to, tz) };
};

/** e.g. pleis-transactions_2026-11-01_0000_to_2026-12-02_0000.csv (the selected period). */
const exportFileName = (query = {}) => {
  const { tz, from, to } = exportPeriod(query);
  const part = (v) => v.replace(" ", "_").replace(":", "");
  return `pleis-transactions_${from ? part(from) : "start"}_to_${part(to || inZone(new Date(), tz))}.csv`;
};

const FILTER_KEYS_IN_HEADER = [
  "dateBasis", "from", "to", "companyOrganizer", "company", "organizations", "organization", "module", "transactionType", "status",
  "refundRelationship", "paymentMethod", "voucherApplied", "settlementTrack", "settlementStatus",
  "batch", "exclusionReason", "excludedBy", "serviceCompleted", "fiscalizationStatus",
  "documentStatus", "invoiceRole", "search", "transactionId", "customer", "email",
];

/**
 * CSV of the filtered rows (#9, #124, #127). Superadmin rows are grouped
 * company > organization > module; refunds and penalties are their own rows.
 * The active filters are written above the header (Filters v5 §2.6).
 * Organizer exports never carry the superadmin columns (#8).
 */
async function exportTransactionsCsv(scope, query = {}) {
  const { match, basisField } = await buildMatch(scope, query);
  const entries = await PaymentLedgerEntry.find(match).sort({ [basisField]: -1, _id: -1 }).limit(50000).lean();
  let rows = await buildRows(entries, scope.isSuperAdmin);
  if (scope.isSuperAdmin) {
    rows = rows.sort(
      (a, b) =>
        String(a.company || "").localeCompare(String(b.company || "")) ||
        String(a.organization || "").localeCompare(String(b.organization || "")) ||
        String(a.category).localeCompare(String(b.category)) ||
        String(b.capturedAt || "").localeCompare(String(a.capturedAt || "")),
    );
  }

  const columns = [
    ...(scope.isSuperAdmin ? [["Company", (r) => r.company]] : []),
    ["Organization", (r) => r.organization],
    ["Module", (r) => r.category],
    ["Transaction type", (r) => r.transactionType],
    ["Captured at (Europe/Zagreb)", (r) => zagreb(r.capturedAt)],
    ["Service completed (payout_eligible_at)", (r) => zagreb(r.dates.payout_eligible_at)],
    ["Transaction ID", (r) => r.transactionId],
    ["Ledger ID", (r) => r.id],
    ["Order reference", (r) => r.reference],
    ["Description", (r) => r.description],
    ["Buyer", (r) => r.user?.name],
    ["Buyer email", (r) => r.user?.email],
    ["Payment method", (r) => r.paymentMethod],
    ["Payment split", (r) =>
      (r.detail.paymentComposition || [])
        .map((p) => `${p.type === "voucher" ? "Voucher" : METHOD_LABEL[p.type] || p.type} ${money(p.amount)}`)
        .join(" + ")],
    ["Gross EUR", (r) => money(r.amount)],
    ["Tip EUR", (r) => money(r.tipAmount)],
    ["Voucher applied EUR", (r) => money(r.voucherAmount)],
    ["Captured EUR", (r) => money(r.capturedAmount)],
    ["Commission rate %", (r) => (r.commissionRate == null ? "" : r.commissionRate)],
    ["Commission EUR", (r) => money(r.commissionAmount)],
    ["Processing fee EUR", (r) => money(r.processingFeeAmount)],
    ["Cancel penalty EUR", (r) => money(r.penaltyAmount)],
    ["Organizer payout EUR", (r) => money(r.organizerNet)],
    ...(scope.isSuperAdmin
      ? [
          ["Service fee EUR", (r) => money(r.serviceFee)],
          ["Pleis gross EUR", (r) => money(r.pleisGross)],
          ["Gateway cost EUR", (r) => money(r.gatewayCost)],
          ["Pleis net EUR", (r) => money(r.pleisNet)],
          ["Rate source", (r) => r.detail.moneySplit.rateSource || ""],
        ]
      : []),
    ["Refunded EUR", (r) => money(r.refundedAmount)],
    ["Refund cause", (r) => r.refundCause || ""],
    ["Refund reason", (r) => r.refundReason || ""],
    ["Refund ID", (r) => r.refundNumber || ""],
    ["Linked transaction", (r) => r.linkedEntryId || ""],
    ["Settlement track", (r) => r.detail.settlement.track],
    ["Settlement status", (r) => (r.settlementStatus === "PAID" ? "SETTLED" : r.settlementStatus)],
    ["Statement", (r) => r.detail.settlement.batch],
    ["Exclusion reason", (r) => r.detail.settlement.exclusionReason || ""],
    ["Fiscalization status", (r) => r.fiscalizationStatus],
    ["Document status", (r) => r.documentStatus],
    ["Documents", (r) => r.detail.fiscalization.documents.map((d) => d.number || d.code).join(" ")],
    ["Status", (r) => r.status],
    ["Edited before payment", (r) => (r.edited ? "yes" : "no")],
  ];

  const active = FILTER_KEYS_IN_HEADER.filter((k) => !["dateBasis", "from", "to"].includes(k))
    .filter((k) => !isAny(query[k]) && toList(query[k]).length)
    .map((k) => `${k}=${toList(query[k]).join("|")}`)
    .join("; ");
  const period = exportPeriod(query);
  const lines = [
    csvCell(`Pleis transactions export · generated ${zagreb(new Date().toISOString())} Europe/Zagreb · ${scope.isSuperAdmin ? "superadmin" : "organizer"} view · ${rows.length} rows`),
    csvCell(
      `Period (${query.dateBasis || "captured_at"}): ${period.from || "start"} – ${period.to || "now"} (${period.tz})`,
    ),
    csvCell(`Filters: ${active || "none"}`),
    columns.map(([h]) => csvCell(h)).join(","),
  ];
  for (const r of rows) lines.push(columns.map(([, f]) => csvCell(f(r))).join(","));
  // UTF-8 with a byte-order mark (Excel reads č, ć, š, ž, đ and € correctly) and CRLF rows.
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

module.exports = {
  DATE_BASIS_FIELD,
  buildMatch,
  buildRow,
  buildRows,
  summarize,
  facets,
  listTransactions,
  getTransaction,
  exportTransactionsCsv,
  exportFileName,
};
