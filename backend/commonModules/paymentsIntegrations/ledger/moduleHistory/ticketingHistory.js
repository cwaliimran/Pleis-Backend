/**
 * Ticketing module page (Requirement Set v13.13 #2; prototype v12.8
 * "Ticketing": one row per ticket state — the newest row is the current state
 * and a gift or transfer supersedes the one before it; gift rows carry no
 * transaction and no price).
 *
 * Source: TicketingBookings (one document per ticket). The purchase row, one
 * row per transferHistory entry and a refund row (order refunded) are rebuilt;
 * scans are counted on the row, they do not change its owner.
 */
const mongoose = require("mongoose");
const c = require("./common");

const RESALE_OF = { none: "none", nameSurname: "name", name: "name", nameSurnameOib: "name_oib", name_oib: "name_oib", oib: "name_oib" };
const PHASE_OF = { regular: "none", earlyBird: "early_bird", lastMinute: "last_minute" };
const SOURCE_OF = {
  eventTicketPurchase: "direct_purchase",
  waitlist: "waitlist",
  giveaway: "giveaway",
  loyaltyReward: "loyalty_reward",
  reward: "loyalty_reward",
};
const INVOICE_STATUS_OF = {
  pending: "created",
  created: "created",
  fiscalized: "fiscalized",
  fiscalization_failed: "error",
  refunded: "voided",
};
const INVOICE_ROLE_OF = {
  service_fee: "ticketing_service_fee",
  tickets: "ticketing_tickets",
  refund_storno: "refund_storno",
  // Phase 5 refund documents of the ticket invoice (Billko §4.5).
  ticket_storno: "refund_storno",
  ticket_correction: "refund_storno",
};
const STORNO_KINDS = ["refund_storno", "ticket_storno", "ticket_correction"];

/**
 * Invoice pair (Billko §13.3: a ticket purchase has exactly two invoices). Complete:
 * the ticket invoice and, when a service fee was charged, its invoice. An organizer
 * never sees the service fee invoice, so for it the ticket invoice decides.
 */
function invoicePairOf(invoices, order, isSuperAdmin) {
  const hasTickets = invoices.some((inv) => inv.kind === "tickets");
  const feeCharged = Number(order?.orderPricing?.taxAmount || 0) > 0;
  const hasFee = invoices.some((inv) => inv.kind === "service_fee");
  return hasTickets && (!isSuperAdmin || !feeCharged || hasFee) ? "complete" : "incomplete";
}

/* ------------------------------------------------------------------ loads */

async function loadContext(bookings) {
  const orderIds = [...new Set(bookings.map((b) => String(b.order)).filter(Boolean))];
  const userIds = new Set();
  bookings.forEach((b) => {
    if (b.user) userIds.add(String(b.user));
    (b.transferHistory || []).forEach((t) => [t.fromUser, t.toUser].filter(Boolean).forEach((u) => userIds.add(String(u))));
    (b.checkInHistory || []).forEach((s) => s.scannedBy && userIds.add(String(s.scannedBy)));
  });
  const eventIds = [...new Set(bookings.map((b) => String(b.ticket?.snapshot?.event || "")).filter(Boolean))];
  const BillkoInvoice = require("../../../fiscalDocuments/models/BillkoInvoice.model");
  const [orgs, orders, ledger, users, events, invoices] = await Promise.all([
    c.loadOrganizations(bookings.map((b) => b.organization)),
    mongoose.connection
      .collection("ticketingorders")
      .find(
        { _id: { $in: orderIds.map((id) => new c.ObjectId(id)) } },
        { projection: { purpose: 1, status: 1, paymentDetails: 1, ticketsPurchased: 1, orderPricing: 1, createdAt: 1 } },
      )
      .toArray(),
    c.loadLedgerByOrder("TICKETING", orderIds.map((id) => new c.ObjectId(id))),
    mongoose.model("User").find({ _id: { $in: [...userIds] } }).select("firstName lastName username email").lean(),
    mongoose.connection
      .collection("events")
      .find({ _id: { $in: eventIds.map((id) => new c.ObjectId(id)) } }, { projection: { "basicInfo.title": 1, schedule: 1 } })
      .toArray(),
    BillkoInvoice.find({ orderId: { $in: [...orderIds, ...bookings.map((b) => String(b._id))] } })
      .select("orderId kind invoiceNumber status fiscalizationNumber seller")
      .lean(),
  ]);
  const byId = (rows) => new Map(rows.map((r) => [String(r._id), r]));
  const invoicesBy = new Map();
  invoices.forEach((inv) => {
    const k = String(inv.orderId);
    if (!invoicesBy.has(k)) invoicesBy.set(k, []);
    invoicesBy.get(k).push(inv);
  });
  return { orgs, orders: byId(orders), ledger, users: byId(users), events: byId(events), invoices: invoicesBy };
}

/* ------------------------------------------------------------------- rows */

const person = (u) => ({ name: c.fullName(u) || "Guest", email: u?.email || undefined });

function unitPrice(snapshot, b) {
  const tsp = snapshot.timeSensitivePricing || {};
  let price = Number(snapshot.price) || 0;
  if (b.pricingPhase === "earlyBird" && Number(tsp.earlyBird?.discountedPrice)) price = Number(tsp.earlyBird.discountedPrice);
  if (b.pricingPhase === "lastMinute" && Number(tsp.lastMinute?.discountedPrice)) price = Number(tsp.lastMinute.discountedPrice);
  const fastTrackFee = b.isFastTrack ? Number(snapshot.fastTrackEntry?.extraPrice) || 0 : 0;
  return { price: c.round2(price + fastTrackFee), fastTrackFee: c.round2(fastTrackFee) };
}

function buildTicketRows(b, ctx, isSuperAdmin, now = Date.now()) {
  const id = String(b._id);
  const s = b.ticket?.snapshot || {};
  const org = ctx.orgs.get(String(b.organization)) || {};
  const order = ctx.orders.get(String(b.order)) || {};
  const ledger = ctx.ledger.get(String(b.order));
  const purchase = ledger?.purchase;
  const event = ctx.events.get(String(s.event)) || {};
  const start = event.schedule?.startDateTime || null;
  const end = event.schedule?.endDateTime || null;
  const eventEnded = Boolean(end && new Date(end).getTime() < now);
  const scans = (b.checkInHistory || []).slice().sort((x, y) => new Date(x.checkedInAt) - new Date(y.checkedInAt));
  const lastScan = scans[scans.length - 1];
  const visits = Number(s.repeatable?.visits) || 1;
  const repeatable = Boolean(s.repeatable?.isRepeatable);
  const resaleProtection = RESALE_OF[s.resaleProtection] || "none";
  const pud = b.ticket?.protectionUserDetails || {};
  const holderDataMissing = resaleProtection !== "none" && !(pud.firstName && pud.surName);
  const { price, fastTrackFee } = unitPrice(s, b);
  const tickets = Number(order.ticketsPurchased) || 1;
  const serviceFee = purchase?.serviceFeeCents != null ? c.round2(purchase.serviceFeeCents / 100 / tickets) : undefined;
  const refunded = order.paymentDetails?.paymentStatus === "refunded" || purchase?.status === "refunded";
  const paidOrder = order.paymentDetails?.paymentStatus === "paid" || Boolean(purchase);
  const hasTransaction = Boolean(purchase) || (paidOrder && price > 0);
  const invoices = [...(ctx.invoices.get(String(b.order)) || []), ...(ctx.invoices.get(id) || [])].filter(
    (inv) => isSuperAdmin || inv.kind !== "service_fee",
  );
  const invoiceStatus = [...new Set(invoices.map((inv) => INVOICE_STATUS_OF[inv.status] || inv.status))];
  const documents = invoices.map((inv) => {
    const storno = inv.kind === "refund_storno";
    return {
      code: storno ? "STORNO" : "INV",
      label: `${storno ? "Credit note" : inv.kind === "service_fee" ? "Service fee invoice" : "Ticket invoice"} ${inv.invoiceNumber || ""}`.trim(),
      subtitle: [inv.seller === "pleis" ? "Pleis key" : "organizer key", inv.fiscalizationNumber ? `JIR ${inv.fiscalizationNumber}` : null, inv.status]
        .filter(Boolean)
        .join(" · "),
      id: String(inv._id),
      number: inv.invoiceNumber || undefined,
    };
  });
  const scanCount = scans.length;
  const used = b.status === "used" || scanCount > 0;
  const usageNote = repeatable ? `${Math.min(scanCount, visits)}/${visits} uses` : undefined;

  const buyer = ctx.users.get(String((b.transferHistory || [])[0]?.fromUser || b.user));
  const states = [
    {
      at: b.createdAt,
      action: "purchase",
      owner: buyer,
      ownerNote: "original buyer",
      pricePaid: hasTransaction ? price : null,
      hasTransaction,
    },
  ];
  (b.transferHistory || [])
    .slice()
    .sort((x, y) => new Date(x.transferDate) - new Date(y.transferDate))
    .forEach((t) => {
      const from = ctx.users.get(String(t.fromUser));
      states.push({
        at: t.transferDate,
        action: Number(s.transferFee) > 0 ? "transfer" : "gift",
        owner: ctx.users.get(String(t.toUser)),
        ownerNote: `from ${c.fullName(from) || "Guest"}`,
        pricePaid: null,
        hasTransaction: false,
      });
    });
  if (refunded) {
    const last = states[states.length - 1];
    states.push({
      at: purchase?.refund?.at || order.updatedAt || b.updatedAt,
      action: "refund",
      owner: last.owner,
      ownerNote: last.ownerNote,
      pricePaid: hasTransaction ? -price : null,
      hasTransaction,
    });
  }

  const statusOfLatest = () => {
    if (refunded) return "refunded";
    if (b.status === "cancelled") return "cancelled";
    if (used) return repeatable && scanCount < visits && !eventEnded ? "partially_used" : "used";
    if (eventEnded) return "expired";
    return "active";
  };

  const base = {
    bookingId: id,
    // The ticket order: its ledger row is the transaction the detail opens.
    orderId: b.order ? String(b.order) : null,
    ticketId: b.ticketBookingId || id,
    billkoItemCode: invoices.find((inv) => inv.kind === "tickets")?.invoiceNumber || null,
    eventId: s.event ? String(s.event) : null,
    eventName: event.basicInfo?.title || s.title || "Event",
    eventScheduleNote: `${c.zagrebShort(start) || "—"}${eventEnded ? " · ended" : ""}`,
    eventEnded,
    ticketTypeCategory: b.ticket?.ticketId ? String(b.ticket.ticketId) : "",
    ticketTypeLabel: s.title || "Ticket",
    usageNote,
    resaleProtection,
    holderDataMissing,
    source: SOURCE_OF[order.purpose] || "direct_purchase",
    ownershipChanged: (b.transferHistory || []).length > 0,
    fastTrack: Boolean(b.isFastTrack),
    timeSensitivePricing: PHASE_OF[b.pricingPhase] || "none",
    repeatable,
    usesRemaining: repeatable ? Math.max(0, visits - scanCount) : null,
    linkedReservation: Boolean(b.reservationRef),
    basePrice: c.round2(s.price),
    fastTrackFee,
    serviceFee: isSuperAdmin ? serviceFee : undefined,
    transferFee: c.round2(s.transferFee || 0),
    taxRate: s.taxPercentage ?? null,
    taxLabel: s.taxRateLabel || null,
    commissionRate: purchase?.rates?.commission != null ? Math.round(purchase.rates.commission * 10000) / 100 : null,
    scanCount,
    scanNote: scanCount ? `${scanCount} scan${scanCount === 1 ? "" : "s"} · last ${c.zagrebShort(lastScan.checkedInAt)}` : "never scanned",
    scanResult: scanCount ? "accepted" : undefined,
    scannedBy: lastScan?.scannedBy ? c.fullName(ctx.users.get(String(lastScan.scannedBy))) || "Staff" : undefined,
    companyId: org.companyId,
    company: org.companyName || "",
    organizationId: String(b.organization),
    organization: org.name || "",
    venue: org.venue || "",
    settlementStatus: c.settlementOf(ledger) || (hasTransaction ? null : "NO_TRANSACTION"),
    batch: purchase?.payoutBatchId ? String(purchase.payoutBatchId) : null,
    linkedTransactionId: purchase?.providerTransactionId || order.paymentDetails?.transactionId || undefined,
    invoiceStatus,
    invoiceRoles: [...new Set(invoices.map((inv) => INVOICE_ROLE_OF[inv.kind]).filter(Boolean))],
    missingFiscalNumber: invoices.some((inv) => inv.status === "fiscalized" && !inv.fiscalizationNumber),
    billkoErrors: invoices.some((inv) => inv.status === "fiscalization_failed"),
    hasStorno: invoices.some((inv) => STORNO_KINDS.includes(inv.kind)),
    invoicePair: invoicePairOf(invoices, order, isSuperAdmin),
    scannedAt: lastScan ? c.zagrebIso(lastScan.checkedInAt) : undefined,
    eventStartAt: c.zagrebIso(start) || "",
    eventEndAt: c.zagrebIso(end) || undefined,
  };

  return states.map((st, index) => {
    const isLatestState = index === states.length - 1;
    const next = states[index + 1];
    const owner = person(st.owner);
    const original = person(buyer);
    return {
      ...base,
      id: `${id}:${index}`,
      action: st.action,
      actionNote: st.action === "refund" ? "order refunded" : undefined,
      status: isLatestState ? statusOfLatest() : "superseded",
      hasTransaction: st.hasTransaction,
      owner,
      ownerNote: st.ownerNote,
      pricePaid: st.pricePaid,
      createdAt: c.zagrebShort(st.at),
      supersededAt: next ? c.zagrebIso(next.at) : undefined,
      changedAt: st.at,
      isLatestState,
      dates: {
        created_at: st.at,
        event_start_at: start,
        event_end_at: end,
        superseded_at: next?.at || null,
        scanned_at: lastScan?.checkedInAt || null,
      },
      detail: {
        ticket: { type: base.ticketTypeLabel, resaleProtection, repeatable, usageNote, fastTrack: base.fastTrack },
        parties: {
          currentOwner: { name: owner.name, subtitle: owner.email || st.ownerNote },
          originalBuyer: { name: original.name, subtitle: original.email || "original buyer" },
        },
        moneySplit: {
          basePrice: base.basePrice,
          pricePaid: st.pricePaid,
          fastTrackFee: fastTrackFee || undefined,
          serviceFee: isSuperAdmin ? serviceFee : undefined,
          transferFee: base.transferFee || undefined,
          taxRate: base.taxRate ?? undefined,
          taxLabel: base.taxLabel || undefined,
          commissionRate: base.commissionRate ?? undefined,
        },
        settlement: { status: base.settlementStatus },
        documents,
      },
    };
  });
}

/* ---------------------------------------------------------------- filters */

const num = (input) => ({ $convert: { input, to: "double", onError: 0, onNull: 0 } });
const exists = (path) => ({ [path]: { $exists: true } });
const zagrebDay = (date) => ({ $dateToString: { format: "%Y-%m-%d", date, timezone: "Europe/Zagreb" } });
const rawsOf = (map, values) => Object.entries(map).filter(([, v]) => values.includes(v)).map(([raw]) => raw);

// unitPrice: the phase price (when set) plus the fast-track fee.
const phasePrice = (phase) => num(`$ticket.snapshot.timeSensitivePricing.${phase}.discountedPrice`);
const UNIT_PRICE = {
  $add: [
    {
      $switch: {
        branches: ["earlyBird", "lastMinute"].map((phase) => ({
          case: { $and: [{ $eq: ["$pricingPhase", phase] }, { $gt: [phasePrice(phase), 0] }] },
          then: phasePrice(phase),
        })),
        default: num("$ticket.snapshot.price"),
      },
    },
    { $cond: ["$isFastTrack", num("$ticket.snapshot.fastTrackEntry.extraPrice"), 0] },
  ],
};
const SCAN_COUNT = { $size: { $ifNull: ["$checkInHistory", []] } };

const lookupOne = (from, localField, project, as) => [
  { $lookup: { from, localField, foreignField: "_id", pipeline: [{ $project: project }], as: `${as}List` } },
  { $set: { [as]: { $first: `$${as}List` } } },
];

async function searchClause(search) {
  if (!c.hasText(search)) return null;
  const r = c.rx(search);
  const BillkoInvoice = require("../../../fiscalDocuments/models/BillkoInvoice.model");
  const [users, events, invoices] = await Promise.all([
    c.userIdsMatching(search),
    mongoose.connection.collection("events").find({ "basicInfo.title": r }, { projection: { _id: 1 } }).limit(2000).toArray(),
    BillkoInvoice.find({ invoiceNumber: r }).select("orderId").limit(2000).lean(),
  ]);
  return {
    $or: [
      { ticketBookingId: r },
      { "ticket.snapshot.title": r },
      ...(users.length ? [{ user: { $in: users } }, { "transferHistory.toUser": { $in: users } }] : []),
      ...(events.length ? [{ "ticket.snapshot.event": { $in: c.idsIn(events.map((e) => e._id)) } }] : []),
      ...(invoices.length ? [{ order: { $in: invoices.map((i) => i.orderId) } }, { _id: { $in: invoices.map((i) => i.orderId) } }] : []),
    ],
  };
}

/**
 * The filter panel as a Mongo pipeline on TicketingBookings, plus the
 * row-level residual (null when the stages decide alone).
 */
async function compile(scope, query) {
  const f = c.parseFilters(query.filters);
  const latestOnly = c.latestOnlyOf(query);
  const basis = query.dateBasis || "created_at";
  const now = new Date();
  const orgIds = await c.scopeOrganizationIds(scope, f);
  const pills = (v) => c.asArray(v);
  const BillkoInvoice = require("../../../fiscalDocuments/models/BillkoInvoice.model");

  // A pending booking is an unpaid checkout; it never became a ticket.
  const stored = [{ status: { $ne: "pending" } }, orgIds ? { organization: { $in: orgIds } } : null];
  const computed = [];
  const residuals = [];
  const need = new Set();

  // Date basis
  const from = c.parseDate(query.from);
  const to = c.parseDate(query.to);
  let sort = { createdAt: -1, _id: -1 };
  if (from || to) {
    const window = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
    const between = (expr) => ({ $expr: { $and: [{ $ne: [{ $ifNull: [expr, null] }, null] }, ...(from ? [{ $gte: [expr, from] }] : []), ...(to ? [{ $lte: [expr, to] }] : [])] } });
    const rowCheck = (row) => c.inDateWindow(row.dates[basis], query);
    if (basis === "created_at") {
      if (latestOnly) {
        // The latest row dates from the purchase or the last transfer.
        stored.push({ $or: [{ createdAt: window }, { "transferHistory.transferDate": window }] });
        computed.push(between({ $max: [{ $max: "$transferHistory.transferDate" }, "$createdAt"] }));
      } else {
        stored.push({ $or: [{ createdAt: window }, { "transferHistory.transferDate": window }] });
        residuals.push(rowCheck);
      }
    } else if (basis === "scanned_at") {
      stored.push({ "checkInHistory.checkedInAt": window });
      computed.push(between({ $max: "$checkInHistory.checkedInAt" }));
      sort = { "checkInHistory.checkedInAt": -1, _id: -1 };
    } else if (basis === "superseded_at") {
      stored.push({ "transferHistory.transferDate": window });
      residuals.push(rowCheck);
      sort = { "transferHistory.transferDate": -1, _id: -1 };
    } else if (basis === "event_start_at" || basis === "event_end_at") {
      need.add("event");
      computed.push(between(`$_event.schedule.${basis === "event_start_at" ? "startDateTime" : "endDateTime"}`));
      sort = { [`_event.schedule.${basis === "event_start_at" ? "startDateTime" : "endDateTime"}`]: -1, _id: -1 };
    }
  }

  // Ticket
  if (c.one(f.event)) stored.push({ "ticket.snapshot.event": { $in: c.idForms(c.one(f.event)) } });
  if (c.one(f.ticketType)) stored.push({ "ticket.ticketId": { $in: c.idForms(c.one(f.ticketType)) } });
  if (f.eventDate && (f.eventDate.start || f.eventDate.end)) {
    need.add("event");
    const day = zagrebDay("$_event.schedule.startDateTime");
    computed.push({
      "_event.schedule.startDateTime": { $ne: null },
      $expr: { $and: [...(f.eventDate.start ? [{ $gte: [day, f.eventDate.start] }] : []), ...(f.eventDate.end ? [{ $lte: [day, f.eventDate.end] }] : [])] },
    });
  }
  const actions = pills(f.action);
  if (actions.length) {
    if (actions.every((a) => a === "transfer" || a === "gift")) stored.push(exists("transferHistory.0"));
    residuals.push((row) => actions.includes(row.action));
  }
  const statuses = pills(f.status);
  if (statuses.length) {
    if (statuses.every((s) => s === "used" || s === "partially_used")) stored.push({ $or: [{ status: "used" }, exists("checkInHistory.0")] });
    residuals.push((row) => statuses.includes(row.status));
  }
  const sources = pills(f.source);
  if (sources.length) {
    need.add("order");
    const raws = rawsOf(SOURCE_OF, sources);
    const or = raws.length ? [{ "_order.purpose": { $in: raws } }] : [];
    if (sources.includes("direct_purchase")) or.push({ "_order.purpose": { $nin: Object.keys(SOURCE_OF).filter((k) => SOURCE_OF[k] !== "direct_purchase") } });
    computed.push({ $or: or.length ? or : [{ _id: { $exists: false } }] });
  }
  const phases = pills(f.timeSensitivePricing);
  if (phases.length) {
    const raws = rawsOf(PHASE_OF, phases).filter((p) => p !== "regular");
    const or = raws.length ? [{ pricingPhase: { $in: raws } }] : [];
    if (phases.includes("none")) or.push({ pricingPhase: { $nin: ["earlyBird", "lastMinute"] } });
    stored.push({ $or: or });
  }
  const resale = pills(f.resaleProtection);
  if (resale.length) {
    const raws = rawsOf(RESALE_OF, resale).filter((r) => r !== "none");
    const or = raws.length ? [{ "ticket.snapshot.resaleProtection": { $in: raws } }] : [];
    if (resale.includes("none")) or.push({ "ticket.snapshot.resaleProtection": { $nin: Object.keys(RESALE_OF).filter((k) => RESALE_OF[k] !== "none") } });
    stored.push({ $or: or });
  }
  stored.push(c.triClause(f.ownershipChanged, exists("transferHistory.0")));
  stored.push(c.triClause(f.fastTrack, { isFastTrack: true }));
  stored.push(c.triClause(f.repeatable, { "ticket.snapshot.repeatable.isRepeatable": true }));
  stored.push(c.triClause(f.linkedReservation, { reservationRef: { $ne: null } }));
  if (!c.isAny(c.asString(f.eventEnded))) {
    need.add("event");
    computed.push(c.triClause(f.eventEnded, { "_event.schedule.endDateTime": { $lt: now } }));
  }
  const hasTx = c.asString(f.hasTransaction) || "any";
  if (hasTx !== "any") {
    need.add("order").add("ledger").add("price");
    const recordHasTx = { $or: [exists("_purchase._id"), { "_order.paymentDetails.paymentStatus": "paid", $expr: { $gt: ["$_unitPrice", 0] } }] };
    // A transfer or gift row carries no transaction, so "no" also keeps transferred tickets.
    computed.push(hasTx === "yes" ? recordHasTx : { $or: [{ $nor: [recordHasTx] }, exists("transferHistory.0")] });
    residuals.push((row) => c.tri(hasTx, row.hasTransaction));
  }
  stored.push(c.rangeExpr(SCAN_COUNT, f.scanCount));
  stored.push(
    c.rangeExpr(
      {
        $cond: [
          "$ticket.snapshot.repeatable.isRepeatable",
          { $max: [0, { $subtract: [{ $max: [1, num("$ticket.snapshot.repeatable.visits")] }, SCAN_COUNT] }] },
          null,
        ],
      },
      f.usesRemaining,
    ),
  );

  // People
  if (c.hasText(f.currentOwner)) {
    const users = await c.userIdsMatching(f.currentOwner);
    stored.push({ $or: [{ user: { $in: users } }, { "transferHistory.toUser": { $in: users } }, { "transferHistory.fromUser": { $in: users } }] });
    residuals.push((row) => c.text(f.currentOwner, row.owner.name, row.owner.email));
  }
  if (c.hasText(f.originalBuyer)) {
    const users = await c.userIdsMatching(f.originalBuyer);
    stored.push({ $or: [{ "transferHistory.0.fromUser": { $in: users } }, { "transferHistory.0": { $exists: false }, user: { $in: users } }] });
  }
  if (c.hasText(f.ticketId)) stored.push({ ticketBookingId: c.rx(f.ticketId) });
  if (c.hasText(f.billkoItemCode)) {
    const invoices = await BillkoInvoice.find({ kind: "tickets", invoiceNumber: c.rx(f.billkoItemCode) }).select("orderId").limit(5000).lean();
    stored.push({ order: { $in: invoices.map((i) => i.orderId) } });
  }

  // Scans
  const scanResults = pills(f.scanResult);
  if (scanResults.length) stored.push(scanResults.includes("accepted") ? exists("checkInHistory.0") : { _id: { $exists: false } });
  stored.push(c.triClause(f.scanned, exists("checkInHistory.0")));
  if (c.hasText(f.scannedBy)) {
    const users = await c.userIdsMatching(f.scannedBy);
    stored.push({ "checkInHistory.scannedBy": { $in: users } });
    need.add("lastScan");
    computed.push({ "_lastScan.scannedBy": { $in: users } });
  }
  if (f.scanTime && (f.scanTime.start || f.scanTime.end)) {
    need.add("lastScan");
    const day = zagrebDay("$_lastScan.checkedInAt");
    computed.push({
      "_lastScan.checkedInAt": { $ne: null },
      $expr: { $and: [...(f.scanTime.start ? [{ $gte: [day, f.scanTime.start] }] : []), ...(f.scanTime.end ? [{ $lte: [day, f.scanTime.end] }] : [])] },
    });
  }

  // Money: the price paid differs per row (a transfer row has none).
  if (c.asRange(f.pricePaid).min !== "" || c.asRange(f.pricePaid).max !== "") {
    residuals.push((row) => row.pricePaid === null || c.range(row.pricePaid, f.pricePaid));
  }
  if (!c.isAny(c.asString(f.discounted))) {
    residuals.push((row) => c.tri(f.discounted, row.pricePaid !== null && row.pricePaid < row.basePrice + (row.fastTrackFee || 0)));
  }
  stored.push(c.rangeExpr(num("$ticket.snapshot.price"), f.basePrice));
  stored.push(c.rangeExpr({ $cond: ["$isFastTrack", num("$ticket.snapshot.fastTrackEntry.extraPrice"), 0] }, f.fastTrackFee));
  stored.push(c.rangeExpr(num("$ticket.snapshot.transferFee"), f.transferFee));
  if (c.one(f.taxRate)) stored.push({ "ticket.snapshot.taxPercentage": { $in: [c.one(f.taxRate), Number(c.one(f.taxRate))] } });
  if (c.one(f.taxLabel)) stored.push({ "ticket.snapshot.taxRateLabel": c.one(f.taxLabel) });
  const serviceFee = c.rangeExpr(
    { $cond: [{ $eq: [{ $ifNull: ["$_purchase.serviceFeeCents", null] }, null] }, null, { $divide: [{ $divide: ["$_purchase.serviceFeeCents", 100] }, { $max: [1, num("$_order.ticketsPurchased")] }] }] },
    f.serviceFee,
  );
  if (serviceFee) {
    // Organizers never see the service fee, so the filter matches none of their tickets.
    if (!scope.isSuperAdmin) stored.push({ _id: { $exists: false } });
    need.add("order").add("ledger");
    computed.push(serviceFee);
  }
  const commission = c.rangeExpr({ $multiply: ["$_purchase.rates.commission", 100] }, f.commissionRate);
  if (commission) {
    need.add("ledger");
    computed.push(commission);
  }

  // Documents and settlement
  const invoiceStatuses = pills(f.invoiceStatus);
  const invoiceRoles = pills(f.invoiceRole);
  const invoiceTris = ["missingFiscalNumber", "billkoErrors", "hasStorno"].filter((id) => !c.isAny(c.asString(f[id])));
  const invoicePair = c.isAny(c.asString(f.invoicePair)) ? null : c.asString(f.invoicePair);
  if (invoicePair) {
    need.add("invoices");
    const hasTickets = { "_inv.kind": "tickets" };
    let complete = hasTickets;
    if (scope.isSuperAdmin) {
      need.add("order");
      complete = { $and: [hasTickets, { $or: [{ "_inv.kind": "service_fee" }, { "_order.orderPricing.taxAmount": { $not: { $gt: 0 } } }] }] };
    }
    computed.push(invoicePair === "complete" ? complete : { $nor: [complete] });
  }
  if (invoiceStatuses.length || invoiceRoles.length || invoiceTris.length) {
    need.add("invoices");
    if (invoiceStatuses.length) computed.push({ "_inv.status": { $in: [...rawsOf(INVOICE_STATUS_OF, invoiceStatuses), ...invoiceStatuses] } });
    if (invoiceRoles.length) computed.push({ "_inv.kind": { $in: rawsOf(INVOICE_ROLE_OF, invoiceRoles) } });
    computed.push(c.triClause(f.missingFiscalNumber, { _inv: { $elemMatch: { status: "fiscalized", fiscalizationNumber: { $in: [null, ""] } } } }));
    computed.push(c.triClause(f.billkoErrors, { "_inv.status": "fiscalization_failed" }));
    computed.push(c.triClause(f.hasStorno, { "_inv.kind": { $in: STORNO_KINDS } }));
  }
  const settlements = pills(f.settlementStatus);
  const batch = c.one(f.batch);
  if (settlements.length || batch) {
    need.add("ledger");
    if (settlements.length) {
      const or = [{ "_purchase.payoutStatus": { $in: c.payoutStatusesOf(settlements) } }];
      if (settlements.includes("NO_TRANSACTION")) {
        need.add("order").add("price");
        or.push({ "_purchase._id": { $exists: false }, $nor: [{ "_order.paymentDetails.paymentStatus": "paid", $expr: { $gt: ["$_unitPrice", 0] } }] });
      }
      computed.push({ $or: or });
    }
    if (batch) computed.push(batch === "not-in-a-batch" ? { "_purchase.payoutBatchId": null } : { "_purchase.payoutBatchId": { $in: c.idForms(batch) } });
  }

  stored.push(await searchClause(query.search));

  const lookups = [];
  if (need.has("order")) lookups.push(...lookupOne("ticketingorders", "order", { purpose: 1, paymentDetails: 1, ticketsPurchased: 1, "orderPricing.taxAmount": 1 }, "_order"));
  if (need.has("ledger")) lookups.push(...c.ledgerLookup("TICKETING", "order"));
  if (need.has("event")) lookups.push(...lookupOne("events", "ticket.snapshot.event", { schedule: 1 }, "_event"));
  if (need.has("invoices")) {
    const kinds = scope.isSuperAdmin ? {} : { kind: { $ne: "service_fee" } };
    const project = { kind: 1, status: 1, fiscalizationNumber: 1 };
    lookups.push(
      { $lookup: { from: BillkoInvoice.collection.name, localField: "order", foreignField: "orderId", pipeline: [{ $match: kinds }, { $project: project }], as: "_invOrder" } },
      { $lookup: { from: BillkoInvoice.collection.name, localField: "_id", foreignField: "orderId", pipeline: [{ $match: kinds }, { $project: project }], as: "_invTicket" } },
      { $set: { _inv: { $concatArrays: ["$_invOrder", "$_invTicket"] } } },
    );
  }
  const sets = {
    ...(need.has("price") ? { _unitPrice: UNIT_PRICE } : {}),
    ...(need.has("lastScan") ? { _lastScan: { $last: { $sortArray: { input: { $ifNull: ["$checkInHistory", []] }, sortBy: { checkedInAt: 1 } } } } } : {}),
  };

  return {
    stages: [...c.matchStage(stored), ...lookups, ...(Object.keys(sets).length ? [{ $set: sets }] : []), ...c.matchStage(computed)],
    sort,
    residual: residuals.length ? (row) => residuals.every((fn) => fn(row)) : null,
  };
}

/* ------------------------------------------------------------------- main */

const PROJECT = Object.fromEntries(
  ["_order", "_orderList", "_ledger", "_purchase", "_event", "_eventList", "_invOrder", "_invTicket", "_inv", "_unitPrice", "_lastScan"].map((k) => [k, 0]),
);

function source(scope, query) {
  const { TicketingBookings } = require("@TicketingBookingsModel");
  const Model = TicketingBookings || mongoose.model("TicketingBookings");
  const build = async (bookings) => {
    const ctx = await loadContext(bookings);
    const now = Date.now();
    return bookings.map((b) => buildTicketRows(b, ctx, scope.isSuperAdmin, now));
  };
  return compile(scope, query).then((compiled) => ({ Model, project: PROJECT, query, build, ...compiled }));
}

async function facets(scope) {
  const { TicketingBookings } = require("@TicketingBookingsModel");
  const Model = TicketingBookings || mongoose.model("TicketingBookings");
  const orgIds = await c.scopeOrganizationIds(scope, {});
  const match = { status: { $ne: "pending" }, ...(orgIds ? { organization: { $in: orgIds } } : {}) };
  const [orgs, events, types] = await Promise.all([
    Model.distinct("organization", match),
    Model.distinct("ticket.snapshot.event", match),
    Model.aggregate([{ $match: match }, { $group: { _id: "$ticket.ticketId", title: { $last: "$ticket.snapshot.title" } } }]),
  ]);
  const [scopeOptions, eventDocs] = await Promise.all([
    c.scopeFacets(scope, orgs),
    mongoose.connection
      .collection("events")
      .find({ _id: { $in: events.filter(Boolean).map((e) => new c.ObjectId(String(e))) } }, { projection: { "basicInfo.title": 1 } })
      .toArray(),
  ]);
  const byLabel = (a, b) => a.label.localeCompare(b.label);
  return {
    ...scopeOptions,
    event: eventDocs.map((e) => ({ value: String(e._id), label: e.basicInfo?.title || String(e._id) })).sort(byLabel),
    ticketType: types.filter((t) => t._id).map((t) => ({ value: String(t._id), label: t.title || String(t._id) })).sort(byLabel),
    scanVenue: scopeOptions.venue,
  };
}

const strip = ({ dates, changedAt, ...row }) => row; // eslint-disable-line no-unused-vars

async function list(scope, query = {}) {
  const { rows, meta } = await c.pageOfRecords(await source(scope, query));
  return {
    rows: rows.map(strip),
    meta,
    facets: String(query.facets || "") === "1" ? await facets(scope) : undefined,
  };
}

const money = (v) => (v === null || v === undefined ? "" : Number(v).toFixed(2));
const CSV_COLUMNS = (isSuperAdmin) => [
  ["Ticket", (r) => r.ticketId],
  ["Action", (r) => r.action],
  ["Status", (r) => r.status],
  ["Created (Europe/Zagreb)", (r) => r.createdAt],
  ["Event", (r) => r.eventName],
  ["Event start", (r) => r.eventStartAt.replace("T", " ")],
  ["Ticket type", (r) => r.ticketTypeLabel],
  ["Owner", (r) => r.owner.name],
  ["Owner email", (r) => r.owner.email || ""],
  ["Source", (r) => r.source],
  ["Base price (EUR)", (r) => money(r.basePrice)],
  ["Price paid (EUR)", (r) => money(r.pricePaid)],
  ...(isSuperAdmin ? [["Service fee (EUR)", (r) => money(r.serviceFee)], ["Company", (r) => r.company]] : []),
  ["Organization", (r) => r.organization],
  ["Scans", (r) => r.scanCount],
  ["Settlement", (r) => r.settlementStatus || ""],
  ["Invoice status", (r) => r.invoiceStatus.join(" ")],
  ["Transaction", (r) => r.linkedTransactionId || ""],
];


async function exportCsv(scope, query = {}) {
  const rows = await c.allRows(await source(scope, query));
  return c.toCsv(rows, CSV_COLUMNS(scope.isSuperAdmin));
}

module.exports = { list, exportCsv, facets, _test: { buildTicketRows, compile } };
