/**
 * Reservations module page (Requirement Set v13.13 #2; prototype v12.8
 * "Reservations": one row per status change, the newest row is the current
 * state, each row a full snapshot; free reservations carry no transaction; the
 * voucher IS the minimum spend).
 *
 * Source: UserReservations. State rows are rebuilt from reservationChanges
 * (status / payment / timing changes with the actor), the check-in and
 * no-show records, and the stored current state.
 */
const mongoose = require("mongoose");
const c = require("./common");

// Page statuses match the Reservations page (prototype v3.2: Need confirmation,
// Awaiting payment, Confirmed, Rejected, Cancelled, Expired, Checked in, No-show),
// so one reservation reads the same in both places (client feedback 17.12.2026).
const STATUS_OF = {
  needsConfirmation: "need_confirmation",
  pendingPayment: "awaiting_payment",
  confirmed: "confirmed",
  checkedIn: "checked_in",
  completed: "checked_in",
  noShow: "no_show",
  rejected: "rejected",
  cancelled: "cancelled",
  deleted: "cancelled",
};
/** Labels of the page statuses, as the Reservations page shows them (CSV uses them too). */
const PAGE_STATUS_LABEL = {
  need_confirmation: "Need confirmation",
  awaiting_payment: "Awaiting payment",
  confirmed: "Confirmed",
  rejected: "Rejected",
  cancelled: "Cancelled",
  expired: "Expired",
  checked_in: "Checked in",
  no_show: "No-show",
};
/** Keys used before 17.12.2026, still accepted in saved filters and links. */
const STATUS_ALIAS = { new: "need_confirmation", show: "checked_in" };
const STATE_LABEL = {
  needsConfirmation: "Awaiting confirmation",
  pendingPayment: "Awaiting payment",
  confirmed: "Confirmed",
  checkedIn: "Checked in",
  completed: "Checked in",
  noShow: "No-show",
  rejected: "Rejected",
  cancelled: "Cancelled",
  deleted: "Deleted",
};
const VOUCHER_STATUS_OF = { pending: "ISSUED", expired: "EXPIRED", cancelled: "CANCELLED", forfeited: "FORFEITED" };
const VIA_OF_RECORD = { staff: "mobile_staff_app", admin: "web_admin_app", scan: "mobile_staff_app", guest: null };

const DAY = 24 * 60 * 60 * 1000;
const eur = (n) => `€${Math.abs(Number(n) || 0).toFixed(2)}`;

function slotsOf(r) {
  const slots = (r.timingSlots?.dateTimeSlots || []).flatMap((d) =>
    (d.timeSlots || []).length ? d.timeSlots.map((t) => ({ start: t.startTime, end: t.endTime })) : [{ start: d.date, end: d.date }],
  );
  return slots.filter((s) => s.start).sort((a, b) => new Date(a.start) - new Date(b.start));
}

const zagrebTime = (d) => (c.zagrebShort(d) || "").slice(11);
const zagrebDay = (d) => (c.zagrebShort(d) || "").slice(0, 10);

/* ------------------------------------------------------------------ loads */

async function loadContext(reservations) {
  const ids = reservations.map((r) => r._id);
  const userIds = new Set();
  reservations.forEach((r) => {
    (r.reservationChanges || []).forEach((ch) => ch.changedBy && userIds.add(String(ch.changedBy)));
    [r.checkInRecord?.by, r.noShowRecord?.by].filter(Boolean).forEach((u) => userIds.add(String(u)));
  });
  const [orgs, ledger, users, types, occasions] = await Promise.all([
    c.loadOrganizations(reservations.map((r) => r.organizationId)),
    c.loadLedgerByOrder("RESERVATION", ids),
    mongoose.model("User").find({ _id: { $in: [...userIds] } }).select("firstName lastName username email userType accountState.userType").lean(),
    mongoose.connection
      .collection("reservationtypes")
      .find({ _id: { $in: reservations.map((r) => r.reservationType).filter(Boolean) } }, { projection: { name: 1, conditionType: 1, requireConfirmationToApprove: 1 } })
      .toArray(),
    mongoose.connection
      .collection("occasions")
      .find({ _id: { $in: reservations.map((r) => r.occasion).filter(Boolean) } }, { projection: { name: 1 } })
      .toArray(),
  ]);
  const byId = (rows) => new Map(rows.map((r) => [String(r._id), r]));
  return { orgs, ledger, users: byId(users), types: byId(types), occasions: byId(occasions) };
}

/* ------------------------------------------------------------------- rows */

function stateEvents(r, ctx) {
  const nameOf = (id) => (id ? c.fullName(ctx.users.get(String(id))) || "Staff" : null);
  const viaOf = (id) => {
    if (!id) return "auto";
    const u = ctx.users.get(String(id));
    if (String(id) === String(r.userId)) return null;
    const type = u?.accountState?.userType || u?.userType;
    return type === "staff" ? "mobile_staff_app" : "web_admin_app";
  };
  const guest = `${r.firstName || ""} ${r.lastName || ""}`.trim() || "Guest";
  const changes = (r.reservationChanges || []).slice().sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  const firstStatus = changes.find((ch) => ch.action === "reservationStatusChanged" && ch.oldValue)?.oldValue;

  const events = [
    {
      at: r.createdAt,
      set: { status: firstStatus || r.status, paymentStatus: "pending" },
      action: "create",
      label: "Created",
      by: guest,
      via: null,
    },
  ];
  changes.forEach((ch) => {
    const by = nameOf(ch.changedBy) || "Auto";
    const via = viaOf(ch.changedBy);
    if (ch.action === "reservationStatusChanged" || ch.action === "cancelled") {
      const status = ch.action === "cancelled" ? "cancelled" : ch.newValue;
      const action = status === "noShow" ? "no_show" : ["cancelled", "rejected", "deleted"].includes(status) ? "cancel" : "update";
      events.push({ at: ch.createdAt, set: { status }, action, label: STATE_LABEL[status] || status, by, via, reason: ch.reason });
    } else if (ch.action === "paymentStatusChanged") {
      const refund = ch.newValue === "refunded";
      events.push({
        at: ch.createdAt,
        set: { paymentStatus: ch.newValue },
        action: refund ? "refund" : "update",
        label: ch.newValue === "paid" ? "Paid" : refund ? "Refunded" : `Payment ${ch.newValue}`,
        by,
        via,
      });
    } else if (ch.action === "refundRequested" || ch.action === "refundProcessed") {
      events.push({ at: ch.createdAt, set: {}, action: "refund", label: ch.action === "refundProcessed" ? "Refund processed" : "Refund requested", by, via });
    } else if (ch.action === "timingChanged") {
      events.push({ at: ch.createdAt, set: {}, action: "update", label: "Time changed", by, via });
    }
  });
  const hasStatus = (s) => events.some((e) => e.set.status === s);
  if (r.checkInRecord?.at && !hasStatus("checkedIn")) {
    events.push({
      at: r.checkInRecord.at,
      set: { status: "checkedIn" },
      action: "update",
      label: "Checked in",
      by: nameOf(r.checkInRecord.by) || guest,
      via: VIA_OF_RECORD[r.checkInRecord.via] ?? null,
    });
  }
  if (r.noShowRecord?.at && !hasStatus("noShow")) {
    events.push({
      at: r.noShowRecord.at,
      set: { status: "noShow" },
      action: "no_show",
      label: "No-show",
      by: nameOf(r.noShowRecord.by) || "Auto",
      via: VIA_OF_RECORD[r.noShowRecord.via] ?? "auto",
    });
  }
  const paid = r.paymentDetails?.paymentStatus;
  if (r.paidAt && ["paid", "refunded"].includes(paid) && !events.some((e) => e.set.paymentStatus === "paid")) {
    events.push({ at: r.paidAt, set: { paymentStatus: "paid" }, action: "update", label: "Paid", by: guest, via: null });
  }

  events.sort((a, b) => new Date(a.at) - new Date(b.at));
  const state = { status: events[0].set.status, paymentStatus: "pending" };
  const rows = events.map((e) => {
    Object.assign(state, e.set);
    return { ...e, status: state.status, paymentStatus: state.paymentStatus };
  });
  if (state.status !== r.status || (paid && state.paymentStatus !== paid)) {
    const action = r.status === "noShow" ? "no_show" : ["cancelled", "rejected", "deleted"].includes(r.status) ? "cancel" : "update";
    rows.push({
      at: r.updatedAt,
      status: r.status,
      paymentStatus: paid || state.paymentStatus,
      action: paid === "refunded" && state.paymentStatus !== "refunded" ? "refund" : action,
      label: STATE_LABEL[r.status] || r.status,
      by: "Auto",
      via: "auto",
    });
  }
  return rows;
}

function voucherOf(r, slots, now) {
  if (!r.voucher?.status) return null;
  const prepaid = c.round2(r.priceBreakDown?.reservationAmount ?? r.voucher.discountAmount ?? r.amount);
  const used = c.round2(r.voucher.usedAmount || 0);
  const balance = ["forfeited", "expired", "cancelled"].includes(r.voucher.status) ? 0 : c.round2(Math.max(0, prepaid - used));
  const validTo = slots.length ? slots[slots.length - 1].end || slots[slots.length - 1].start : null;
  const t = validTo ? new Date(validTo).getTime() : null;
  let status = VOUCHER_STATUS_OF[r.voucher.status];
  // A live voucher (pending / applied) is read against its use and validity:
  // partly spent → PARTIALLY_USED, nothing left → USED, past the last slot → EXPIRED.
  if (["pending", "applied"].includes(r.voucher.status)) {
    if (used > 0) status = balance > 0 ? "PARTIALLY_USED" : "USED";
    if (status !== "USED" && t && t < now) status = "EXPIRED";
  }
  return {
    code: r.voucher.code,
    status: status || "ISSUED",
    prepaidAmount: prepaid,
    balance,
    validUntil: validTo ? `${t < now ? "expired" : "to"} ${zagrebDay(validTo).slice(0, 5)} ${zagrebTime(validTo)}` : undefined,
    expiringWithin7Days: Boolean(t && t >= now && t - now <= 7 * DAY && status === "ISSUED"),
    validToIso: validTo,
    // Void voucher (Requirement Set #39): manual deductions, newest first.
    deductions: (r.voucher.deductions || [])
      .slice()
      .reverse()
      .map((d) => ({
        amount: c.round2(d.amount),
        balanceAfter: c.round2(d.balanceAfter),
        by: d.byName || null,
        role: d.role || null,
        via: d.via === "mobile_staff_app" ? "Staff app" : "Web admin",
        at: d.at ? `${zagrebDay(d.at)} ${zagrebTime(d.at)}` : null,
      })),
  };
}

function buildReservationRows(r, ctx, now = Date.now()) {
  const id = String(r._id);
  const org = ctx.orgs.get(String(r.organizationId)) || {};
  const type = ctx.types.get(String(r.reservationType)) || {};
  const ledger = ctx.ledger.get(id);
  const slots = slotsOf(r);
  const first = slots[0];
  const amount = c.round2(r.priceBreakDown?.reservationFinalAmount ?? r.amount);
  const condition = amount > 0 || type.conditionType === "minimumSpend" ? "minimum_spend" : "free";
  const typeLabel = type.name || r.reservationSnapshot?.name || "Reservation";
  const voucher = voucherOf(r, slots, now);
  const isToday = first ? zagrebDay(first.start) === zagrebDay(new Date(now)) : false;
  const slotNote = [
    first ? `${isToday ? "Today" : zagrebDay(first.start).slice(0, 5)} ${zagrebTime(first.start)}` : "—",
    typeLabel,
    condition === "minimum_spend" ? "min spend" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  // Free reservations carry no transaction; a prepaid one shows its ledger row (or nothing yet).
  const settlementStatus = c.settlementOf(ledger) || (condition === "free" ? "NO_TRANSACTION" : null);
  const occasion = r.occasion ? ctx.occasions.get(String(r.occasion))?.name : undefined;
  const contactPhone = r.phoneNumber?.number ? `${r.phoneNumber.code || ""} ${r.phoneNumber.number}`.trim() : undefined;
  const deadlinePassed = r.status === "pendingPayment" && r.lockUntil && new Date(r.lockUntil).getTime() < now;

  const events = stateEvents(r, ctx);
  const confirmedEvent = events.find((e) => e.status === "confirmed");
  const autoConfirmed = Boolean(confirmedEvent && (confirmedEvent.action === "create" || confirmedEvent.via === "auto"));
  const rejection = events.find((e) => e.status === "rejected");
  const purchase = ledger?.purchase;
  const settlementNote = purchase
    ? [
        c.SETTLEMENT_OF[purchase.payoutStatus],
        purchase.payoutEligibleAt ? `eligible ${c.zagrebShort(purchase.payoutEligibleAt)}` : null,
        purchase.exclusionReason || null,
      ]
        .filter(Boolean)
        .join(" · ")
    : condition === "free"
      ? "Free reservation — no transaction"
      : "No capture yet";

  const pick = (s) => events.find((e) => e.status === s)?.at || null;
  const base = {
    reservationDocId: id,
    reservationId: r.bookingId || id,
    guestName: `${r.firstName || ""} ${r.lastName || ""}`.trim() || "Guest",
    companyId: org.companyId,
    company: org.companyName || "",
    organizationId: String(r.organizationId || ""),
    organization: org.name || "",
    venue: org.venue || "",
    isToday,
    slotNote,
    slotStartsAt: first ? c.zagrebIso(first.start) : "",
    reservationTypeCategory: r.reservationType ? String(r.reservationType) : "",
    reservationTypeLabel: typeLabel,
    guests: Number(r.partySize) || 0,
    table: r.numberOfTables ? `${r.numberOfTables} table${r.numberOfTables === 1 ? "" : "s"}` : undefined,
    condition,
    voucher: voucher ? (({ validToIso, ...v }) => v)(voucher) : null, // eslint-disable-line no-unused-vars
    deadlinePassed: Boolean(deadlinePassed),
    autoConfirmed,
    hasRejectionReason: Boolean(rejection?.reason),
    hasGuestNote: Boolean(r.notes && String(r.notes).trim()),
    occasionId: r.occasion ? String(r.occasion) : undefined,
    occasion,
    contactPhone,
    settlementStatus,
    exclusionReason: purchase?.exclusionReason || null,
    amount,
    dates: {
      slot_start: first?.start || null,
      created_at: r.createdAt,
      confirmed_at: pick("confirmed"),
      payment_deadline_at: r.lockUntil || null,
      checked_in_at: r.checkInRecord?.at || pick("checkedIn"),
      no_show_marked_at: r.noShowRecord?.at || pick("noShow"),
      updated_at: r.updatedAt,
    },
  };

  return events.map((e, index) => {
    const isLatestState = index === events.length - 1;
    let status = STATUS_OF[e.status] || "need_confirmation";
    if (status === "awaiting_payment" && isLatestState && deadlinePassed) status = "expired";
    const staffLabel = e.action === "create" ? base.guestName : e.by;
    return {
      ...base,
      id: `${id}:${index}`,
      action: e.action,
      status,
      statusNote: [e.label !== STATE_LABEL[e.status] ? e.label : null, e.reason || null].filter(Boolean).join(" · ") || undefined,
      staffLabel,
      staffVia: e.via,
      createdAt: c.zagrebShort(e.at),
      changedAt: e.at,
      isLatestState,
      detail: {
        reservation: {
          typeLabel,
          condition,
          guests: base.guests,
          table: base.table,
          occasion,
          contact: [contactPhone, r.email].filter(Boolean).join(" · ") || undefined,
        },
        voucherNote: voucher
          ? `${voucher.code} · ${voucher.status} · ${eur(voucher.balance)} of ${eur(voucher.prepaidAmount)}`
          : condition === "free"
            ? "Free reservation — no voucher"
            : undefined,
        staff: { label: staffLabel, via: e.via },
        settlement: { status: settlementStatus, note: settlementNote },
      },
    };
  });
}

/* ---------------------------------------------------------------- filters */

const RAW_OF_STATUS = Object.entries(STATUS_OF).reduce((acc, [raw, s]) => ({ ...acc, [s]: [...(acc[s] || []), raw] }), {});
const KNOWN_RAW = Object.keys(STATUS_OF);

/** The current state as a page status (the latest row). */
function statusClause(status, now) {
  const overdue = { lockUntil: { $lt: now } };
  switch (status) {
    case "need_confirmation":
      return { status: { $nin: KNOWN_RAW.filter((s) => s !== "needsConfirmation") } };
    case "awaiting_payment":
      return { status: "pendingPayment", $nor: [overdue] };
    case "expired":
      return { status: "pendingPayment", ...overdue };
    default:
      return RAW_OF_STATUS[status] ? { status: { $in: RAW_OF_STATUS[status] } } : null;
  }
}

/** Reservations that may hold a row with the status (all-states mode); null when any may. */
function everStatusClause(status, now) {
  if (!["checked_in", "no_show", "rejected", "cancelled", "expired"].includes(status)) return null;
  const current = statusClause(status, now);
  return status === "expired" ? current : { $or: [current, { "reservationChanges.newValue": { $in: RAW_OF_STATUS[status] } }] };
}

const regexOn = (input, q) => ({ $regexMatch: { input, regex: c.escapeRegex(String(q).trim()), options: "i" } });
const str = (path) => ({ $ifNull: [{ $toString: path }, ""] });
const concatArrays = (path) => ({
  $reduce: { input: { $ifNull: [path, []] }, initialValue: [], in: { $concatArrays: ["$$value", { $ifNull: ["$$this", []] }] } },
});

// First slot start (slotsOf): the earliest time slot, or the earliest slot date.
const SLOT_START = { $ifNull: [{ $min: concatArrays("$timingSlots.dateTimeSlots.timeSlots.startTime") }, { $min: "$timingSlots.dateTimeSlots.date" }] };
// Voucher validity: the end of the last slot.
const SLOT_END = {
  $ifNull: [
    { $max: concatArrays("$timingSlots.dateTimeSlots.timeSlots.endTime") },
    { $max: concatArrays("$timingSlots.dateTimeSlots.timeSlots.startTime") },
    { $max: "$timingSlots.dateTimeSlots.date" },
  ],
};
const HAS_VOUCHER = { $gt: [{ $strLenCP: str("$voucher.status") }, 0] };

/** voucherOf in Mongo: prepaid amount, balance and status of the guest's voucher. */
function voucherFields(now) {
  const prepaid = { $ifNull: ["$priceBreakDown.reservationAmount", "$voucher.discountAmount", "$amount", 0] };
  const used = { $ifNull: ["$voucher.usedAmount", 0] };
  const closed = { $in: ["$voucher.status", ["forfeited", "expired", "cancelled"]] };
  const balance = { $cond: [closed, 0, { $max: [0, { $subtract: [prepaid, used] }] }] };
  const live = { $in: ["$voucher.status", ["pending", "applied"]] };
  return {
    $set: {
      _vPrepaid: { $cond: [HAS_VOUCHER, prepaid, null] },
      _vBalance: { $cond: [HAS_VOUCHER, balance, null] },
      _vStatus: {
        $cond: [
          HAS_VOUCHER,
          {
            $switch: {
              branches: [
                { case: { $not: [live] }, then: {
                    $switch: {
                      branches: Object.entries(VOUCHER_STATUS_OF).map(([raw, label]) => ({ case: { $eq: ["$voucher.status", raw] }, then: label })),
                      default: "ISSUED",
                    },
                  },
                },
                { case: { $and: [{ $gt: [used, 0] }, { $lte: [balance, 0] }] }, then: "USED" },
                { case: { $and: [{ $ne: [SLOT_END, null] }, { $lt: [SLOT_END, now] }] }, then: "EXPIRED" },
                { case: { $gt: [used, 0] }, then: "PARTIALLY_USED" },
              ],
              default: "ISSUED",
            },
          },
          null,
        ],
      },
    },
  };
}

async function searchClause(search) {
  if (!c.hasText(search)) return null;
  const r = c.rx(search);
  return {
    $or: [
      { bookingId: r },
      { firstName: r },
      { lastName: r },
      { email: r },
      { "phoneNumber.number": r },
      { "voucher.code": r },
      { $expr: regexOn({ $concat: [str("$firstName"), " ", str("$lastName")] }, search) },
      ...(c.ObjectId.isValid(String(search).trim()) ? [{ _id: new c.ObjectId(String(search).trim()) }] : []),
    ],
  };
}

const DATE_FIELD = { created_at: "createdAt", updated_at: "updatedAt", payment_deadline_at: "lockUntil" };
const DATE_SORT = {
  slot_start: { "timingSlots.dateTimeSlots.timeSlots.startTime": -1, createdAt: -1, _id: -1 },
  created_at: { createdAt: -1, _id: -1 },
  payment_deadline_at: { lockUntil: -1, _id: -1 },
};
const CHANGE_TO = { confirmed_at: "confirmed", checked_in_at: "checkedIn", no_show_marked_at: "noShow" };
const RECORD_OF = { checked_in_at: "checkInRecord.at", no_show_marked_at: "noShowRecord.at" };

/** Date basis → record clauses (stored, then on the computed slot start) and a row check. */
function dateBasisOf(basis, query) {
  const from = c.parseDate(query.from);
  const to = c.parseDate(query.to);
  if (!from && !to) return {};
  const window = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
  if (DATE_FIELD[basis]) return { stored: { [DATE_FIELD[basis]]: window } };
  if (basis === "slot_start") {
    // Any slot in the window (index), then the first slot exactly.
    const dayWindow = { ...(from ? { $gte: new Date(from.getTime() - DAY) } : {}), ...(to ? { $lte: to } : {}) };
    const exact = [];
    if (from) exact.push({ $gte: ["$_slotStart", from] });
    if (to) exact.push({ $lte: ["$_slotStart", to] });
    return {
      stored: { $or: [{ "timingSlots.dateTimeSlots.timeSlots.startTime": window }, { "timingSlots.dateTimeSlots.date": dayWindow }] },
      computed: { $expr: { $and: exact } },
    };
  }
  if (CHANGE_TO[basis]) {
    const or = [{ reservationChanges: { $elemMatch: { newValue: CHANGE_TO[basis], createdAt: window } } }];
    if (RECORD_OF[basis]) or.push({ [RECORD_OF[basis]]: window });
    if (basis === "confirmed_at") or.push({ createdAt: window }); // confirmed on creation
    return { stored: { $or: or }, residual: (row) => c.inDateWindow(row.dates[basis], query) };
  }
  return {};
}

/**
 * The filter panel as a Mongo pipeline on UserReservations, plus the
 * row-level residual (null when the stages decide alone).
 */
async function compile(scope, query) {
  const f = c.parseFilters(query.filters);
  const latestOnly = c.latestOnlyOf(query);
  const basis = query.dateBasis || "slot_start";
  const now = new Date();
  const orgIds = await c.scopeOrganizationIds(scope, f);
  const pills = (v) => c.asArray(v);

  const stored = [{ status: { $ne: "deleted" } }, orgIds ? { organizationId: { $in: orgIds } } : null];
  const sets = [];
  const lookups = [];
  const computed = [];
  const residuals = [];
  const needSlotStart = () => !sets.includes("slot") && sets.push("slot");

  const date = dateBasisOf(basis, query);
  stored.push(date.stored);
  if (date.computed) {
    needSlotStart();
    computed.push(date.computed);
  }
  if (date.residual) residuals.push(date.residual);

  // Reservation
  if (c.one(f.reservationType)) stored.push({ reservationType: { $in: c.idForms(c.one(f.reservationType)) } });
  const tod = c.rangeExpr({ $add: [{ $hour: { date: "$_slotStart", timezone: "Europe/Zagreb" } }, { $divide: [{ $minute: { date: "$_slotStart", timezone: "Europe/Zagreb" } }, 60] }] }, f.timeOfDay);
  if (tod) {
    needSlotStart();
    computed.push(tod);
  }
  const actions = pills(f.action);
  if (actions.length) residuals.push((row) => actions.includes(row.action));
  const statuses = [...new Set(pills(f.status).map((s) => STATUS_ALIAS[s] || s))];
  if (statuses.length) {
    if (latestOnly) stored.push({ $or: statuses.map((s) => statusClause(s, now) || { _id: { $exists: false } }) });
    else {
      const ever = statuses.map((s) => everStatusClause(s, now));
      if (ever.every(Boolean)) stored.push({ $or: ever });
      residuals.push((row) => statuses.includes(row.status));
    }
  }
  const conditions = pills(f.condition);
  let minSpend = null;
  const minSpendClause = async () => {
    if (!minSpend) {
      const types = await mongoose.connection.collection("reservationtypes").find({ conditionType: "minimumSpend" }, { projection: { _id: 1 } }).toArray();
      minSpend = {
        $or: [
          { $expr: { $gt: [{ $ifNull: ["$priceBreakDown.reservationFinalAmount", "$amount", 0] }, 0] } },
          { reservationType: { $in: types.map((t) => t._id) } },
        ],
      };
    }
    return minSpend;
  };
  if (conditions.length === 1) stored.push(conditions[0] === "free" ? { $nor: [await minSpendClause()] } : await minSpendClause());
  stored.push(c.rangeExpr({ $ifNull: ["$partySize", 0] }, f.partySize));
  if (c.hasText(f.table)) {
    stored.push({
      numberOfTables: { $gt: 0 },
      $expr: regexOn({ $concat: [str("$numberOfTables"), { $cond: [{ $eq: ["$numberOfTables", 1] }, " table", " tables"] }] }, f.table),
    });
  }
  if (c.one(f.occasion)) stored.push({ occasion: { $in: c.idForms(c.one(f.occasion)) } });
  stored.push(c.triClause(f.hasGuestNote, { notes: /\S/ }));
  if (!c.isAny(c.asString(f.autoConfirmed))) residuals.push((row) => c.tri(f.autoConfirmed, row.autoConfirmed));
  stored.push(
    c.triClause(f.hasRejectionReason, {
      reservationChanges: { $elemMatch: { action: "reservationStatusChanged", newValue: "rejected", reason: /\S/ } },
    }),
  );
  if (c.hasText(f.contactPhone)) {
    stored.push({ "phoneNumber.number": /\S/, $expr: regexOn({ $concat: [str("$phoneNumber.code"), " ", str("$phoneNumber.number")] }, f.contactPhone) });
  }

  // Staff: who made a change is known per row only.
  ["confirmedBy", "checkedInBy", "closedBy"].forEach((id) => c.hasText(f[id]) && residuals.push((row) => c.text(f[id], row.staffLabel)));
  if (c.one(f.staffActionVia)) residuals.push((row) => row.staffVia === c.one(f.staffActionVia));

  // Money / voucher
  const voucherFilters = [
    c.rangeExpr("$_vPrepaid", f.prepaidAmount),
    c.rangeExpr("$_vPrepaid", f.initialValue),
    c.rangeExpr("$_vBalance", f.voucherBalance),
    c.rangeExpr("$_vBalance", f.unspentBalance),
    pills(f.voucherStatus).length ? { _vStatus: { $in: pills(f.voucherStatus) } } : null,
  ].filter(Boolean);
  if (voucherFilters.length) {
    sets.push("voucher");
    computed.push(...voucherFilters);
  }
  if (c.hasText(f.voucherCode)) stored.push({ "voucher.status": /\S/, "voucher.code": c.rx(f.voucherCode) });

  // Settlement: the reservation's purchase row in the ledger.
  const settlements = pills(f.settlementStatus);
  const exclusions = pills(f.exclusionReason);
  if (settlements.length || exclusions.length) {
    lookups.push(...c.ledgerLookup("RESERVATION"));
    if (settlements.length) {
      const or = [{ "_purchase.payoutStatus": { $in: c.payoutStatusesOf(settlements) } }];
      if (settlements.includes("NO_TRANSACTION")) or.push({ $and: [{ "_purchase._id": { $exists: false } }, { $nor: [await minSpendClause()] }] });
      computed.push({ $or: or });
    }
    if (exclusions.length) computed.push({ "_purchase.exclusionReason": { $in: exclusions } });
  }

  stored.push(await searchClause(query.search));

  const setStages = [
    ...(sets.includes("slot") ? [{ $set: { _slotStart: SLOT_START } }] : []),
    ...(sets.includes("voucher") ? [voucherFields(now)] : []),
  ];
  return {
    stages: [...c.matchStage(stored), ...setStages, ...lookups, ...c.matchStage(computed)],
    sort: DATE_SORT[basis] || { updatedAt: -1, _id: -1 },
    residual: residuals.length ? (row) => residuals.every((fn) => fn(row)) : null,
  };
}

/* ------------------------------------------------------------------- main */

const PROJECT = {
  "reservationSnapshot.description": 0,
  transferHistory: 0,
  _ledger: 0,
  _purchase: 0,
  _slotStart: 0,
  _vPrepaid: 0,
  _vBalance: 0,
  _vStatus: 0,
};

async function build(reservations) {
  const ctx = await loadContext(reservations);
  const now = Date.now();
  return reservations.map((r) => buildReservationRows(r, ctx, now));
}

async function source(scope, query) {
  const { UserReservations } = require("@UserReservationsModel");
  return { Model: UserReservations, project: PROJECT, query, build, ...(await compile(scope, query)) };
}

async function facets(scope) {
  const { UserReservations } = require("@UserReservationsModel");
  const orgIds = await c.scopeOrganizationIds(scope, {});
  const match = orgIds ? { organizationId: { $in: orgIds } } : {};
  const [orgs, typeIds, occasionIds] = await Promise.all([
    UserReservations.distinct("organizationId", match),
    UserReservations.distinct("reservationType", match),
    UserReservations.distinct("occasion", match),
  ]);
  const [scopeOptions, types, occasions] = await Promise.all([
    c.scopeFacets(scope, orgs),
    mongoose.connection.collection("reservationtypes").find({ _id: { $in: typeIds.filter(Boolean) } }, { projection: { name: 1 } }).toArray(),
    mongoose.connection.collection("occasions").find({ _id: { $in: occasionIds.filter(Boolean) } }, { projection: { name: 1 } }).toArray(),
  ]);
  const opts = (rows) => rows.map((x) => ({ value: String(x._id), label: x.name || String(x._id) })).sort((a, b) => a.label.localeCompare(b.label));
  return { ...scopeOptions, reservationType: opts(types), occasion: opts(occasions), redeemableAt: scopeOptions.venue };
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
  ["Reservation", (r) => r.reservationId],
  ["Action", (r) => r.action],
  ["Status", (r) => PAGE_STATUS_LABEL[r.status] || r.status],
  ["Changed at (Europe/Zagreb)", (r) => r.createdAt],
  ["Guest", (r) => r.guestName],
  ...(isSuperAdmin ? [["Company", (r) => r.company]] : []),
  ["Organization", (r) => r.organization],
  ["Slot", (r) => r.slotStartsAt.replace("T", " ")],
  ["Reservation type", (r) => r.reservationTypeLabel],
  ["Condition", (r) => r.condition],
  ["Party size", (r) => r.guests],
  ["Prepaid (EUR)", (r) => (r.voucher ? r.voucher.prepaidAmount.toFixed(2) : "")],
  ["Voucher", (r) => r.voucher?.code || ""],
  ["Voucher status", (r) => r.voucher?.status || ""],
  ["Voucher balance (EUR)", (r) => (r.voucher ? r.voucher.balance.toFixed(2) : "")],
  ["Changed by", (r) => r.staffLabel],
  ["Via", (r) => r.staffVia || ""],
  ["Settlement", (r) => r.settlementStatus || ""],
];


async function exportCsv(scope, query = {}) {
  const rows = await c.allRows(await source(scope, query));
  return c.toCsv(rows, CSV_COLUMNS(scope.isSuperAdmin));
}

module.exports = { list, exportCsv, facets, _test: { buildReservationRows, compile } };
