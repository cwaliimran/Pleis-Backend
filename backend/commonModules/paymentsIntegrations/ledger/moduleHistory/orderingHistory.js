/**
 * Ordering module page (Requirement Set v13.13 #2; prototype v12.8 "Ordering":
 * one row per status change, the newest row is the current state; fulfilment
 * and payment are two independent axes; cash and the venue terminal route to
 * the off-app track; a rejected or cancelled order has no track at all).
 *
 * Source: MenuOrders. The state rows are rebuilt from updateHistory (status /
 * payment changes with actor and channel), the in-app capture (paidAt) and a
 * staff Mark as Paid / Unpaid. A later round is items added to the open tab
 * after the order was placed (add-more pushes onto the same order), told apart
 * by the item's creation time.
 */
const mongoose = require("mongoose");
const c = require("./common");

const OFFAPP_METHODS = new Set(["cash", "cardTerminal", "other"]);
const LATER_ROUND_MS = 60 * 1000;

const FULFILMENT_OF = {
  pendingPayment: "pending",
  pending: "pending",
  preorder: "pending",
  confirmed: "confirmed",
  sent: "confirmed",
  ready: "confirmed",
  delivered: "delivered",
  completed: "delivered",
  rejected: "rejected",
  cancelled: "cancelled",
  expired: "cancelled",
};
const STATE_LABEL = {
  pendingPayment: "Awaiting payment",
  pending: "Placed",
  preorder: "Placed",
  confirmed: "Confirmed",
  sent: "Sent",
  ready: "Ready",
  delivered: "Delivered",
  completed: "Delivered",
  rejected: "Rejected",
  cancelled: "Cancelled",
  expired: "Expired",
};
const CANCEL_REASONS = new Set([
  "item_out_of_stock",
  "venue_busy_or_closing",
  "customer_request",
  "customer_not_found_at_table",
  "other",
]);
const DELIVERY_METHOD_OF = { tableDelivery: "table_delivery", counterPickup: "counter_pickup", toGo: "to_go" };
const VIA_OF_ROLE = { staff: "mobile_staff_app", organizer: "web_admin_app", admin: "web_admin_app", manager: "web_admin_app" };

const eur = (n) => `€${Math.abs(Number(n) || 0).toFixed(2)}`;

/** Status in the prototype's single-axis vocabulary (config.getOrderStatus). */
const orderStatusOf = ({ fulfilment, payment, paymentType }) => {
  if (fulfilment !== "delivered") {
    return { pending: "sent", confirmed: "preparing", rejected: "rejected", cancelled: "cancelled" }[fulfilment] || "sent";
  }
  if (payment === "paid") return "paid";
  return paymentType === "pay_later" ? "awaiting_payment" : "delivered";
};

const objectIdTime = (id) => {
  try {
    return new mongoose.Types.ObjectId(String(id)).getTimestamp().getTime();
  } catch {
    return null;
  }
};

/* ------------------------------------------------------------------ loads */

async function loadContext(orders) {
  const ids = orders.map((o) => o._id);
  const userIds = new Set();
  orders.forEach((o) => {
    if (o.user) userIds.add(String(o.user));
    (o.updateHistory || []).forEach((h) => h.updatedBy && userIds.add(String(h.updatedBy)));
  });
  const reservationIds = orders
    .flatMap((o) => [o.reservation, ...(o.paymentComposition || []).map((p) => p.reservation)])
    .filter(Boolean);

  const PaymentConfirmation = require("../../../fiscalDocuments/models/PaymentConfirmation.model");
  const BillkoInvoice = require("../../../fiscalDocuments/models/BillkoInvoice.model");
  const [orgs, ledger, users, options, reservations, confirmations, invoices, points] = await Promise.all([
    c.loadOrganizations(orders.map((o) => o.organization)),
    c.loadLedgerByOrder("ORDERING", ids),
    mongoose.model("User").find({ _id: { $in: [...userIds] } }).select("firstName lastName username email").lean(),
    mongoose
      .model("DeliveryOptions")
      .find({ _id: { $in: orders.map((o) => o.deliveryOption).filter(Boolean) } })
      .select("title deliveryMethod")
      .lean(),
    reservationIds.length
      ? mongoose.model("UserReservations").find({ _id: { $in: reservationIds } }).select("voucher.code").lean()
      : [],
    PaymentConfirmation.find({ orderId: { $in: ids } })
      .select("confirmationNumber orderId status cancelsConfirmationId createdAt")
      .lean(),
    BillkoInvoice.find({ orderId: { $in: ids } }).select("orderId kind invoiceNumber status fiscalizationNumber createdAt").lean(),
    mongoose.connection
      .collection("unifiedwallettransactions")
      .find({ domainType: "menuorders", type: "earn", entityId: { $in: ids } }, { projection: { entityId: 1 } })
      .toArray(),
  ]);
  const byId = (rows) => new Map(rows.map((r) => [String(r._id), r]));
  const group = (rows) => {
    const m = new Map();
    rows.forEach((r) => {
      const k = String(r.orderId);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
    });
    return m;
  };
  return {
    orgs,
    ledger,
    users: byId(users),
    options: byId(options),
    reservations: byId(reservations),
    confirmations: group(confirmations),
    invoices: group(invoices),
    pointsAwarded: new Set(points.map((p) => String(p.entityId))),
  };
}

/* ------------------------------------------------------------------- rows */

function documentsOf(order, ctx) {
  const docs = [];
  (ctx.confirmations.get(String(order._id)) || []).forEach((pc) => {
    const storno = Boolean(pc.cancelsConfirmationId);
    docs.push({
      code: storno ? "STORNO" : "CONF",
      label: `${storno ? "Storno confirmation" : "Payment confirmation"} ${pc.confirmationNumber}`,
      subtitle: `${pc.confirmationNumber} · OVO NIJE FISKALIZIRANI RAČUN · ${pc.status || ""}`.trim(),
      number: pc.confirmationNumber,
    });
  });
  (ctx.invoices.get(String(order._id)) || []).forEach((inv) => {
    const storno = /storno/i.test(inv.kind || "");
    docs.push({
      code: storno ? "STORNO" : "INV",
      label: `${storno ? "Storno invoice" : "Invoice"} ${inv.invoiceNumber || ""}`.trim(),
      subtitle: [inv.invoiceNumber, inv.fiscalizationNumber ? `JIR ${inv.fiscalizationNumber}` : null, inv.status]
        .filter(Boolean)
        .join(" · "),
      id: String(inv._id),
      number: inv.invoiceNumber || undefined,
    });
  });
  return docs;
}

/**
 * Ordered state rows of one order. Each event sets the status and/or the
 * payment status; the events are replayed in time order so every row carries
 * the full state at that moment (a full snapshot, prototype v12.8).
 */
function stateChanges(order, ctx) {
  const guest = ctx.users.get(String(order.user));
  const guestLabel = c.fullName(guest) || "Guest";
  const actor = (h) => {
    const d = h.updateData || {};
    const userId = String(d.updateBy || h.updatedBy || "");
    const isGuest = userId && userId === String(order.user);
    const name = d.byName || c.fullName(ctx.users.get(userId)) || (isGuest ? guestLabel : userId ? "Staff" : "System");
    const via = d.via || (isGuest ? "guest_app" : VIA_OF_ROLE[d.byRole] || "web_admin_app");
    return { by: name, via };
  };
  const paymentLabel = (ps) =>
    ({ paid: "Paid", unpaidClosed: "Marked unpaid", refunded: "Refunded", failed: "Payment failed" })[ps] || `Payment ${ps}`;

  // No recorded status change: an auto-accepted order is confirmed (or waits
  // for payment) from the moment it is placed.
  const history = (order.updateHistory || []).slice().sort((a, b) => new Date(a.updatedAt) - new Date(b.updatedAt));
  const autoAccepted =
    !history.some((h) => h.updateData?.status) && ["confirmed", "pendingPayment"].includes(order.status);

  const events = [
    {
      at: order.createdAt,
      set: { status: autoAccepted ? order.status : "pending", paymentStatus: "pending" },
      label: autoAccepted ? "Placed · auto-accepted" : "Placed",
      by: guestLabel,
      via: "guest_app",
    },
  ];
  let paidRecorded = false;
  history.forEach((h) => {
    const d = h.updateData || {};
    const who = actor(h);
    if (d.status) events.push({ at: h.updatedAt, set: { status: d.status }, label: STATE_LABEL[d.status] || d.status, ...who });
    if (d.paymentStatus) {
      if (d.paymentStatus === "paid") paidRecorded = true;
      events.push({ at: h.updatedAt, set: { paymentStatus: d.paymentStatus }, label: paymentLabel(d.paymentStatus), ...who });
    }
  });
  (order.editHistory || []).forEach((e) =>
    events.push({
      at: e.at,
      set: {},
      label: "Edited",
      by: e.byName || c.fullName(ctx.users.get(String(e.by))) || "Staff",
      via: e.via || "web_admin_app",
    }),
  );
  // In-app capture (webhook / finalizer) or Mark as Paid is not in updateHistory.
  if (!paidRecorded && ["paid", "refunded"].includes(order.paymentStatus) && (order.paidAt || order.manualPaymentStatus)) {
    const manual = order.manualPaymentStatus?.action === "paid" ? order.manualPaymentStatus : null;
    events.push({
      at: manual?.at || order.paidAt,
      set: { paymentStatus: "paid" },
      label: "Paid",
      by: manual ? manual.byName || "Staff" : guestLabel,
      via: manual ? manual.via || "web_admin_app" : "guest_app",
    });
  }
  if (order.manualPaymentStatus?.action === "unpaidClosed" && !history.some((h) => h.updateData?.paymentStatus === "unpaidClosed")) {
    const m = order.manualPaymentStatus;
    events.push({ at: m.at, set: { paymentStatus: "unpaidClosed" }, label: "Marked unpaid", by: m.byName || "Staff", via: m.via || "web_admin_app" });
  }
  if (order.refund?.status === "refunded" && !history.some((h) => h.updateData?.paymentStatus === "refunded")) {
    events.push({
      at: order.refund.refundedAt || order.updatedAt,
      set: { paymentStatus: "refunded" },
      label: "Refunded",
      by: c.fullName(ctx.users.get(String(order.refund.requestedBy))) || "System",
      via: "web_admin_app",
    });
  }

  events.sort((a, b) => new Date(a.at) - new Date(b.at));
  const state = { status: "pending", paymentStatus: "pending" };
  let cancelActor = null;
  const changes = events.map((e) => {
    Object.assign(state, e.set);
    if (e.set.status === "cancelled" || e.set.status === "rejected") cancelActor = e.by;
    return { at: e.at, status: state.status, paymentStatus: state.paymentStatus, label: e.label, by: e.by, via: e.via };
  });
  // The stored current state wins over a gap in the history (a system job).
  if (state.status !== order.status || (order.paymentStatus && state.paymentStatus !== order.paymentStatus)) {
    changes.push({
      at: order.updatedAt,
      status: order.status,
      paymentStatus: order.paymentStatus || state.paymentStatus,
      label: state.status !== order.status ? STATE_LABEL[order.status] || order.status : paymentLabel(order.paymentStatus),
      by: "System",
      via: "web_admin_app",
    });
  }
  return { changes, cancelActor };
}


function buildOrderRows(order, ctx) {
  const id = String(order._id);
  const org = ctx.orgs.get(String(order.organization)) || {};
  const option = ctx.options.get(String(order.deliveryOption)) || {};
  const ledger = ctx.ledger.get(id);
  const purchase = ledger?.purchase;
  const pb = order.priceBreakdown || {};

  const lines = [...(order.items || []), ...(order.combos || [])];
  const itemCount = lines.reduce((n, l) => n + (Number(l.quantity) || 0), 0);
  const placedAt = new Date(order.createdAt).getTime();
  const laterLines = lines.filter((l) => {
    const t = objectIdTime(l._id);
    return t && t - placedAt > LATER_ROUND_MS;
  });
  const hasLaterRounds = laterLines.length > 0;

  const voucherReservation = (order.paymentComposition || []).find((p) => p.type === "voucher" && p.reservation)?.reservation;
  const voucherCode = voucherReservation ? ctx.reservations.get(String(voucherReservation))?.voucher?.code : undefined;
  const linkedReservation = Boolean(order.reservation || voucherReservation);

  const total = c.round2(order.totalPrice);
  const tip = Number(pb.tip) || 0;
  const voucher = Number(pb.voucherDiscount) || 0;
  const subtotal = c.round2(pb.itemsTotal ?? order.totalPrice);
  const paymentType = order.paymentTiming === "payLater" ? "pay_later" : "pay_now";
  const deliveryMethod = DELIVERY_METHOD_OF[option.deliveryMethod || order.pickupType] || "counter_pickup";
  const locationLabel = [option.title, order.tableNumber ? `Stol ${order.tableNumber}` : null].filter(Boolean).join(" · ") || "—";
  const deadEnd = ["rejected", "cancelled", "expired"].includes(order.status) && !purchase;
  const settlementTrack = deadEnd ? "none" : OFFAPP_METHODS.has(order.paymentMethod) || purchase?.paymentChannel === "offapp" ? "offapp" : "payout";
  const settlementStatus = c.settlementOf(ledger);
  const fiscalizationStatus = purchase?.fiscalizationStatus || null;
  const reasonRaw = order.reasonForRejection || order.reasonForCancellation || null;
  const cancelReason = reasonRaw ? (CANCEL_REASONS.has(reasonRaw) ? reasonRaw : "other") : undefined;
  const reasonNote = order.noteForRejection || order.noteForCancellation || (reasonRaw && !CANCEL_REASONS.has(reasonRaw) ? reasonRaw : "");
  const transactionRef = purchase?.providerTransactionId || order.transactionId || "—";
  const documents = documentsOf(order, ctx);

  const settlementNote = !purchase
    ? "—"
    : [
        settlementStatus,
        purchase.payoutEligibleAt ? `eligible ${c.zagrebShort(purchase.payoutEligibleAt)}` : null,
        purchase.exclusionReason || null,
      ]
        .filter(Boolean)
        .join(" · ");

  const { changes, cancelActor } = stateChanges(order, ctx);
  const deliveredAt = changes.find((ch) => FULFILMENT_OF[ch.status] === "delivered")?.at || null;
  const closingChange = [...changes]
    .reverse()
    .find(
      (ch) =>
        ["rejected", "cancelled", "expired"].includes(ch.status) ||
        (FULFILMENT_OF[ch.status] === "delivered" && ["paid", "unpaidClosed", "refunded"].includes(ch.paymentStatus)),
    );

  const base = {
    orderId: id,
    orderReference: order.orderNumber,
    transactionRef,
    companyId: org.companyId,
    company: org.companyName || "",
    organizationId: String(order.organization),
    organization: org.name || "",
    venue: org.venue || "",
    deliveryLocationId: order.deliveryOption ? String(order.deliveryOption) : null,
    locationLabel,
    deliveryMethod,
    roundType: "first",
    roundLabel: hasLaterRounds ? `First order + ${laterLines.length} later line${laterLines.length === 1 ? "" : "s"}` : "First order",
    hasLaterRounds,
    itemCount,
    itemsNote: order.notes ? `Guest note: ${order.notes}` : undefined,
    voucherCode,
    paymentType,
    paymentMethod: order.paymentMethodLabel || order.paymentMethod,
    total,
    totalNote: [tip ? `incl. tip ${eur(tip)}` : null, voucher ? `voucher −${eur(voucher)}` : null].filter(Boolean).join(" · ") || undefined,
    tipAmount: tip,
    voucherDiscount: voucher,
    subtotal,
    taxTotal: c.round2(pb.tax || 0),
    voucherReleased: c.round2(order.refund?.voucherReleased || 0),
    cancelReason,
    reasonNote: reasonNote || undefined,
    cancelledBy: cancelActor || undefined,
    customerNotified: undefined,
    settlementTrack,
    settlementStatus,
    batch: purchase?.payoutBatchId ? String(purchase.payoutBatchId) : null,
    fiscalizationStatus,
    hasGuestNote: Boolean(order.notes && String(order.notes).trim()),
    loyaltyPointsAwarded: ctx.pointsAwarded.has(id),
    linkedReservation,
    dates: {
      order_created_at: order.createdAt,
      order_delivered_at: deliveredAt,
      order_paid_at: order.paidAt || order.manualPaymentStatus?.at || null,
      order_closed_at: closingChange?.at || null,
      customer_notified_at: null,
    },
  };

  return changes.map((ch, index) => {
    const fulfilment = FULFILMENT_OF[ch.status] || "pending";
    const payment = ["paid", "refunded"].includes(ch.paymentStatus) ? "paid" : "unpaid";
    const isLatestState = index === changes.length - 1;
    return {
      ...base,
      id: `${id}:${index}`,
      stateLabel: ch.label,
      fulfilment,
      payment,
      status: orderStatusOf({ fulfilment, payment, paymentType }),
      handledBy: ch.by,
      handledVia: ch.via,
      createdAt: c.zagrebShort(ch.at),
      createdAtIso: c.zagrebIso(ch.at),
      changedAt: ch.at,
      isLatestState,
      detail: {
        order: { note: order.notes || undefined },
        money: {
          orderTotal: total,
          subtotal,
          tipNote: tip ? eur(tip) : "—",
          voucherNote: voucher ? `−${eur(voucher)}${voucherCode ? ` · ${voucherCode}` : ""}` : "—",
          transactionGrossNote: purchase
            ? `${eur((purchase.grossCents ?? purchase.amountCents ?? 0) / 100)} covers the whole tab — see tx ${transactionRef}`
            : "—",
        },
        settlement: {
          track: settlementTrack,
          settlementNote,
          fiscalizationNote: fiscalizationStatus || "—",
        },
        documents,
      },
    };
  });
}

/* ---------------------------------------------------------------- filters */

const RAW_OF_FULFILMENT = {
  pending: ["pendingPayment", "pending", "preorder"],
  confirmed: ["confirmed", "sent", "ready"],
  delivered: ["delivered", "completed"],
  rejected: ["rejected"],
  cancelled: ["cancelled", "expired"],
};
const PAID_RAW = ["paid", "refunded"];
const DEAD_END = ["rejected", "cancelled", "expired"];
const NOT_PENDING = [
  ...RAW_OF_FULFILMENT.confirmed,
  ...RAW_OF_FULFILMENT.delivered,
  ...RAW_OF_FULFILMENT.rejected,
  ...RAW_OF_FULFILMENT.cancelled,
];

/** The order's current state as a prototype status (the latest row; orderStatusOf). */
function statusClause(status) {
  const delivered = { status: { $in: RAW_OF_FULFILMENT.delivered } };
  switch (status) {
    case "sent":
      return { status: { $nin: NOT_PENDING } };
    case "preparing":
      return { status: { $in: RAW_OF_FULFILMENT.confirmed } };
    case "rejected":
      return { status: { $in: RAW_OF_FULFILMENT.rejected } };
    case "cancelled":
      return { status: { $in: RAW_OF_FULFILMENT.cancelled } };
    case "paid":
      return { ...delivered, paymentStatus: { $in: PAID_RAW } };
    case "awaiting_payment":
      return { ...delivered, paymentStatus: { $nin: PAID_RAW }, paymentTiming: "payLater" };
    case "delivered":
      return { ...delivered, paymentStatus: { $nin: PAID_RAW }, paymentTiming: { $ne: "payLater" } };
    default:
      return null;
  }
}

/**
 * Orders that may hold a row with the status at some change (all-states
 * mode); null when any order may. The row check itself is residual.
 */
function everStatusClause(status) {
  const everDelivered = {
    $or: [
      { status: { $in: RAW_OF_FULFILMENT.delivered } },
      { "updateHistory.updateData.status": { $in: RAW_OF_FULFILMENT.delivered } },
    ],
  };
  if (status === "rejected" || status === "cancelled") return statusClause(status);
  if (["paid", "awaiting_payment", "delivered"].includes(status)) return everDelivered;
  return null;
}

const lineHas = (field, values) => ({
  $or: [{ [`items.menuItemSnapShot.${field}`]: { $in: values } }, { [`combos.comboSnapShot.${field}`]: { $in: values } }],
});
const someLineFlag = (field, state) => {
  const s = c.asString(state) || "any";
  if (s === "any") return null;
  return s === "yes"
    ? lineHas(field, [true])
    : {
        $or: [
          { items: { $elemMatch: { [`menuItemSnapShot.${field}`]: { $ne: true } } } },
          { combos: { $elemMatch: { [`comboSnapShot.${field}`]: { $ne: true } } } },
        ],
      };
};

const LATER_LINE = {
  $anyElementTrue: [
    {
      $map: {
        input: { $concatArrays: [{ $ifNull: ["$items", []] }, { $ifNull: ["$combos", []] }] },
        as: "line",
        in: { $gt: [{ $subtract: [{ $toDate: "$$line._id" }, "$createdAt"] }, LATER_ROUND_MS] },
      },
    },
  ],
};
// reasonForRejection || reasonForCancellation
const REASON = {
  $cond: [
    { $gt: [{ $strLenCP: { $ifNull: [{ $toString: "$reasonForRejection" }, ""] } }, 0] },
    { $toString: "$reasonForRejection" },
    { $ifNull: [{ $toString: "$reasonForCancellation" }, ""] },
  ],
};
// A reason outside the list reads as "other" (and is its own note).
const OTHER_REASON = { _reason: { $nin: [...CANCEL_REASONS].filter((r) => r !== "other").concat(["", null]) } };
const FREE_TEXT_REASON = { _reason: { $nin: [...CANCEL_REASONS, "", null] } };

async function deliveryMethodClause(selected, orgIds) {
  const rawOf = Object.fromEntries(Object.entries(DELIVERY_METHOD_OF).map(([raw, v]) => [v, raw]));
  const raw = selected.map((v) => rawOf[v]).filter(Boolean);
  const known = Object.keys(DELIVERY_METHOD_OF);
  const options = await mongoose
    .model("DeliveryOptions")
    .find({ deliveryMethod: { $in: known }, ...(orgIds ? { organization: { $in: orgIds } } : {}) })
    .select("_id deliveryMethod")
    .lean();
  const withMethod = options.map((o) => o._id);
  const or = [
    { deliveryOption: { $in: options.filter((o) => raw.includes(o.deliveryMethod)).map((o) => o._id) } },
    { deliveryOption: { $nin: withMethod }, pickupType: { $in: raw } },
  ];
  // Neither the option nor the order names a method → counter pickup.
  if (selected.includes("counter_pickup")) or.push({ deliveryOption: { $nin: withMethod }, pickupType: { $nin: known } });
  return { $or: or };
}

async function searchClause(search) {
  if (!c.hasText(search)) return null;
  const r = c.rx(search);
  const { UserReservations } = require("@UserReservationsModel");
  const PaymentLedgerEntry = require("../PaymentLedgerEntry.model");
  const [users, options, reservations, ledger] = await Promise.all([
    c.userIdsMatching(search),
    mongoose.model("DeliveryOptions").find({ title: r }).select("_id").limit(2000).lean(),
    UserReservations.find({ "voucher.code": r }).select("_id").limit(2000).lean(),
    PaymentLedgerEntry.find({ module: "ORDERING", providerTransactionId: r }).select("orderId").limit(2000).lean(),
  ]);
  return {
    $or: [
      { orderNumber: r },
      { transactionId: r },
      { tableNumber: r },
      { "updateHistory.updateData.byName": r },
      ...(options.length ? [{ deliveryOption: { $in: options.map((o) => o._id) } }] : []),
      ...(users.length
        ? [{ user: { $in: users } }, { "updateHistory.updatedBy": { $in: users } }, { "updateHistory.updateData.updateBy": { $in: users } }]
        : []),
      ...(reservations.length ? [{ "paymentComposition.reservation": { $in: reservations.map((x) => x._id) } }] : []),
      ...(ledger.length ? [{ _id: { $in: ledger.map((x) => x.orderId) } }] : []),
    ],
  };
}

const DATE_SORT = {
  order_created_at: { createdAt: -1, _id: -1 },
  order_paid_at: { paidAt: -1, createdAt: -1, _id: -1 },
};

/** Date basis → record clause, and the row check when the date is not stored. */
function dateBasisOf(basis, query) {
  const from = c.parseDate(query.from);
  const to = c.parseDate(query.to);
  if (!from && !to) return { clause: null, residual: null };
  const window = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  const rowCheck = (row) => c.inDateWindow(row.dates[basis], query);
  switch (basis) {
    case "order_created_at":
      return { clause: { createdAt: window }, residual: null };
    case "order_paid_at":
      return {
        clause: { $or: [{ paidAt: window }, { paidAt: null, "manualPaymentStatus.at": window }] },
        residual: null,
      };
    case "order_delivered_at":
      return {
        clause: {
          $or: [
            { updateHistory: { $elemMatch: { "updateData.status": { $in: RAW_OF_FULFILMENT.delivered }, updatedAt: window } } },
            { status: { $in: RAW_OF_FULFILMENT.delivered }, updatedAt: window },
          ],
        },
        residual: rowCheck,
      };
    case "order_closed_at":
      // A closing change (possibly reopened since) is no later than updatedAt.
      return {
        clause: {
          $or: [
            { status: { $in: [...DEAD_END, ...RAW_OF_FULFILMENT.delivered] } },
            { "updateHistory.updateData.status": { $in: [...DEAD_END, ...RAW_OF_FULFILMENT.delivered] } },
          ],
          ...(from ? { updatedAt: { $gte: from } } : {}),
        },
        residual: rowCheck,
      };
    default:
      // A date the system does not record (customer notified) matches nothing.
      return { clause: { _id: { $exists: false } }, residual: null };
  }
}

/**
 * The filter panel as a Mongo pipeline on MenuOrders, plus the row-level
 * residual (null when the stages decide alone).
 */
async function compile(scope, query) {
  const f = c.parseFilters(query.filters);
  const latestOnly = c.latestOnlyOf(query);
  const basis = query.dateBasis || "order_created_at";
  const orgIds = await c.scopeOrganizationIds(scope, f);
  const pills = (v) => c.asArray(v);

  const stored = [
    // An auto-accept pay-now order never paid was never shown to staff.
    { $or: [{ hideUntilPaid: { $ne: true } }, { paymentStatus: { $in: PAID_RAW } }] },
    orgIds ? { organization: { $in: orgIds } } : null,
  ];
  const computed = [];
  const lookups = [];
  const residuals = [];

  const date = dateBasisOf(basis, query);
  stored.push(date.clause);
  if (date.residual) residuals.push(date.residual);

  // Order
  if (c.one(f.deliveryLocation)) stored.push({ deliveryOption: { $in: c.idForms(c.one(f.deliveryLocation)) } });
  const statuses = pills(f.status);
  if (statuses.length) {
    if (latestOnly) stored.push({ $or: statuses.map(statusClause).filter(Boolean) });
    else {
      const ever = statuses.map(everStatusClause);
      if (ever.every(Boolean)) stored.push({ $or: ever });
      residuals.push((row) => statuses.includes(row.status));
    }
  }
  const timing = pills(f.paymentType);
  if (timing.length === 1) stored.push(timing[0] === "pay_later" ? { paymentTiming: "payLater" } : { paymentTiming: { $ne: "payLater" } });
  if (pills(f.deliveryMethod).length) stored.push(await deliveryMethodClause(pills(f.deliveryMethod), orgIds));
  if (c.asString(f.round) === "later") stored.push({ $expr: LATER_LINE });
  stored.push(
    c.triClause(f.linkedReservation, {
      $or: [{ reservation: { $ne: null } }, { paymentComposition: { $elemMatch: { type: "voucher", reservation: { $ne: null } } } }],
    }),
  );
  stored.push(c.rangeExpr({ $add: [{ $sum: "$items.quantity" }, { $sum: "$combos.quantity" }] }, f.itemCount));
  stored.push(c.triClause(f.hasGuestNote, { notes: /\S/ }));
  if (!c.isAny(c.asString(f.loyaltyPointsAwarded))) {
    lookups.push({
      $lookup: {
        from: "unifiedwallettransactions",
        localField: "_id",
        foreignField: "entityId",
        pipeline: [{ $match: { domainType: "menuorders", type: "earn" } }, { $limit: 1 }, { $project: { _id: 1 } }],
        as: "_points",
      },
    });
    computed.push(c.triClause(f.loyaltyPointsAwarded, { "_points.0": { $exists: true } }));
  }

  // Staff and closing: who made a change is known per row only.
  if (c.hasText(f.handledBy)) residuals.push((row) => c.text(f.handledBy, row.handledBy));
  if (c.one(f.handledVia)) residuals.push((row) => row.handledVia === c.one(f.handledVia));
  if (c.hasText(f.cancelledBy)) {
    stored.push({ $or: [{ status: { $in: ["cancelled", "rejected"] } }, { "updateHistory.updateData.status": { $in: ["cancelled", "rejected"] } }] });
    residuals.push((row) => c.text(f.cancelledBy, row.cancelledBy));
  }
  const reasons = pills(f.cancelReason);
  const reasonNote = c.asString(f.hasReasonNote) || "any";
  if (reasons.length || reasonNote !== "any") {
    lookups.unshift({ $set: { _reason: REASON } });
    if (reasons.length) {
      const known = reasons.filter((r) => CANCEL_REASONS.has(r) && r !== "other");
      computed.push({
        $or: [...(known.length ? [{ _reason: { $in: known } }] : []), ...(reasons.includes("other") ? [OTHER_REASON] : [])],
      });
    }
    computed.push(
      c.triClause(reasonNote, { $or: [{ noteForRejection: /[\s\S]/ }, { noteForCancellation: /[\s\S]/ }, FREE_TEXT_REASON] }),
    );
  }

  // Money
  stored.push(c.rangeExpr("$totalPrice", f.orderTotal));
  stored.push(c.rangeExpr({ $ifNull: ["$priceBreakdown.itemsTotal", "$totalPrice"] }, f.subtotal));
  stored.push(c.rangeExpr({ $ifNull: ["$priceBreakdown.voucherDiscount", 0] }, f.voucherApplied));
  stored.push(c.rangeExpr({ $ifNull: ["$refund.voucherReleased", 0] }, f.voucherReleased));
  stored.push(c.rangeExpr({ $ifNull: ["$priceBreakdown.tip", 0] }, f.tip));
  stored.push(c.rangeExpr({ $ifNull: ["$priceBreakdown.tax", 0] }, f.taxTotal));

  // Items: a filter on order lines matches an order with at least one such line.
  if (c.one(f.menuItem)) stored.push({ "items.menuItem": { $in: c.idForms(c.one(f.menuItem)) } });
  if (c.one(f.combo)) stored.push({ "combos.combo": { $in: c.idForms(c.one(f.combo)) } });
  [
    ["menuList", "menu"],
    ["venueSubcategory", "subCategory"],
    ["presetType", "presetType"],
    ["brand", "brand"],
    ["serving", "servingSize"],
  ].forEach(([id, field]) => c.one(f[id]) && stored.push(lineHas(field, c.idForms(c.one(f[id])))));
  ["cuisine", "dietTags", "allergens", "daypart"].forEach((id) => pills(f[id]).length && stored.push(lineHas(id, pills(f[id]))));
  const itemStatuses = pills(f.itemStatus);
  if (itemStatuses.length) {
    const acceptedLine = { $or: [{ "items.status": "confirmed" }, { "combos.0": { $exists: true } }] };
    stored.push({
      $or: itemStatuses.map((s) => {
        if (s === "rejected") return { "items.status": "rejected" };
        if (s === "sent") return { $or: [{ "items.status": "pending" }, { $and: [statusClause("sent"), acceptedLine] }] };
        return { $and: [statusClause(s) || { _id: { $exists: false } }, acceptedLine] };
      }),
    });
  }
  stored.push(someLineFlag("isTogo", f.toGoAllowed));
  stored.push(someLineFlag("isRequiresOrderConfirmation", f.confirmationRequired));

  // Settlement and documents: the order's purchase row in the ledger.
  const tracks = pills(f.settlementTrack);
  const settlements = pills(f.settlementStatus);
  const fiscal = pills(f.fiscalizationStatus);
  const batch = c.one(f.batch);
  if (tracks.length || settlements.length || fiscal.length || batch) {
    lookups.push(...c.ledgerLookup("ORDERING"));
    const none = { status: { $in: DEAD_END }, "_purchase._id": { $exists: false } };
    const offapp = { $or: [{ paymentMethod: { $in: [...OFFAPP_METHODS] } }, { "_purchase.paymentChannel": "offapp" }] };
    if (tracks.length) {
      computed.push({
        $or: tracks.map((t) =>
          t === "none" ? none : t === "offapp" ? { $and: [{ $nor: [none] }, offapp] } : { $nor: [none, offapp] },
        ),
      });
    }
    if (settlements.length) computed.push({ "_purchase.payoutStatus": { $in: c.payoutStatusesOf(settlements) } });
    if (fiscal.length) computed.push({ "_purchase.fiscalizationStatus": { $in: fiscal } });
    if (batch) computed.push(batch === "not-in-a-batch" ? { "_purchase.payoutBatchId": null } : { "_purchase.payoutBatchId": { $in: c.idForms(batch) } });
  }

  stored.push(await searchClause(query.search));

  return {
    stages: [...c.matchStage(stored), ...lookups, ...c.matchStage(computed)],
    sort: DATE_SORT[basis] || { updatedAt: -1, _id: -1 },
    residual: residuals.length ? (row) => residuals.every((fn) => fn(row)) : null,
  };
}

/* ------------------------------------------------------------------- main */

const PROJECT = {
  "items.menuItemSnapShot.description": 0,
  "combos.comboSnapShot.description": 0,
  _ledger: 0,
  _purchase: 0,
  _points: 0,
  _reason: 0,
};

async function build(orders) {
  const ctx = await loadContext(orders);
  return orders.map((order) => buildOrderRows(order, ctx));
}

async function source(scope, query) {
  const MenuOrders = require("@OrdersModel");
  return { Model: MenuOrders, project: PROJECT, query, build, ...(await compile(scope, query)) };
}

async function facets(scope) {
  const MenuOrders = require("@OrdersModel");
  const orgIds = await c.scopeOrganizationIds(scope, {});
  const match = orgIds ? { organization: { $in: orgIds } } : {};
  const [orgs, options, items, menus, combos] = await Promise.all([
    MenuOrders.distinct("organization", match),
    MenuOrders.distinct("deliveryOption", match),
    MenuOrders.aggregate([
      { $match: match },
      { $unwind: "$items" },
      { $group: { _id: "$items.menuItem", title: { $last: "$items.menuItemSnapShot.title" }, menu: { $last: "$items.menuItemSnapShot.menu" } } },
      { $limit: 2000 },
    ]),
    MenuOrders.distinct("items.menuItemSnapShot.menu", match),
    MenuOrders.aggregate([
      { $match: match },
      { $unwind: "$combos" },
      { $group: { _id: "$combos.combo", title: { $last: "$combos.comboSnapShot.title" } } },
      { $limit: 500 },
    ]),
  ]);
  const [scopeOptions, optionDocs, menuDocs] = await Promise.all([
    c.scopeFacets(scope, orgs),
    mongoose.model("DeliveryOptions").find({ _id: { $in: options.filter(Boolean) } }).select("title organization").lean(),
    menus.length
      ? mongoose.connection.collection("menus").find({ _id: { $in: menus.filter(Boolean).map((m) => new c.ObjectId(String(m))) } }, { projection: { title: 1 } }).toArray()
      : [],
  ]);
  const byLabel = (a, b) => a.label.localeCompare(b.label);
  const orgName = new Map(scopeOptions.organization.map((o) => [o.value, o.label]));
  return {
    ...scopeOptions,
    deliveryLocation: optionDocs
      .map((o) => ({ value: String(o._id), label: `${o.title}${orgName.size > 1 && orgName.get(String(o.organization)) ? ` · ${orgName.get(String(o.organization))}` : ""}` }))
      .sort(byLabel),
    menuItem: items.filter((i) => i._id).map((i) => ({ value: String(i._id), label: i.title || String(i._id) })).sort(byLabel),
    menuList: menuDocs.map((m) => ({ value: String(m._id), label: m.title || String(m._id) })).sort(byLabel),
    combo: combos.filter((i) => i._id).map((i) => ({ value: String(i._id), label: i.title || String(i._id) })).sort(byLabel),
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

const CSV_COLUMNS = (isSuperAdmin) => [
  ["Order", (r) => r.orderReference],
  ["State", (r) => r.stateLabel],
  ["Changed at (Europe/Zagreb)", (r) => r.createdAt],
  ...(isSuperAdmin ? [["Company", (r) => r.company]] : []),
  ["Organization", (r) => r.organization],
  ["Location", (r) => r.locationLabel],
  ["Delivery method", (r) => r.deliveryMethod],
  ["Round", (r) => r.roundLabel],
  ["Items", (r) => r.itemCount],
  ["Timing", (r) => r.paymentType],
  ["Payment method", (r) => r.paymentMethod],
  ["Order total (EUR)", (r) => r.total.toFixed(2)],
  ["Subtotal (EUR)", (r) => r.subtotal.toFixed(2)],
  ["Tip (EUR)", (r) => r.tipAmount.toFixed(2)],
  ["Voucher applied (EUR)", (r) => r.voucherDiscount.toFixed(2)],
  ["Fulfilment", (r) => r.fulfilment],
  ["Payment", (r) => r.payment],
  ["Status", (r) => r.status],
  ["Cancel or reject reason", (r) => r.cancelReason || ""],
  ["Changed by", (r) => r.handledBy],
  ["Changed via", (r) => r.handledVia],
  ["Settlement track", (r) => r.settlementTrack],
  ["Settlement status", (r) => r.settlementStatus || ""],
  ["Fiscalization", (r) => r.fiscalizationStatus || ""],
  ["Transaction", (r) => r.transactionRef],
];


async function exportCsv(scope, query = {}) {
  const rows = await c.allRows(await source(scope, query));
  return c.toCsv(rows, CSV_COLUMNS(scope.isSuperAdmin));
}

module.exports = { list, exportCsv, facets, _test: { buildOrderRows, orderStatusOf, compile } };
