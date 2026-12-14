/**
 * Shared pieces of the module pages (Requirement Set v13.13 #2: Ordering,
 * Reservations, Ticketing; prototype v12.8 "One row per status change").
 *
 * The module pages list operational records (orders, reservations, tickets),
 * not money events, so they read the module's own collection and join the
 * payment ledger for the settlement columns. Filters arrive as the page's
 * filter-panel values (JSON) and run with the same semantics as the panel:
 * OR within a filter, AND across filters, ranges inclusive (Filters v5 §2.1).
 *
 * Query first: each page turns the filters into a Mongo pipeline on the
 * module's collection (stored fields, plus a $lookup only when a filter reads
 * a related collection), Mongo sorts and cuts the page, and only the records
 * of that page are joined to users, organizations, the ledger and documents
 * (pageOfRecords). A page is a page of records: with "Latest state only" one
 * row per record, otherwise every state row of each record.
 */
const mongoose = require("mongoose");
const PaymentLedgerEntry = require("../PaymentLedgerEntry.model");

const ObjectId = mongoose.Types.ObjectId;

// Register the models this page reads (the server registers them too; a
// script or test may not have).
const MODEL_ALIASES = [
  "@UsersModel",
  "@OrganizationModel",
  "@DeliveryOptionsModel",
  "@OrdersModel",
  "@UserReservationsModel",
  "@ReservationTypeModel",
  "@EventsModel",
  "@TicketingsModel",
  "@TicketingBookingsModel",
  "@TicketingOrdersModel",
];
function ensureModels() {
  MODEL_ALIASES.forEach((alias) => {
    try {
      require(alias);
    } catch {
      /* optional in this deployment */
    }
  });
}
ensureModels();

// Upper bound of records one request reads when a row-level filter needs a
// scan, and of records in one CSV export.
const MAX_SCAN = 20000;
// Records joined and built per round trip while scanning.
const CHUNK = 200;

const isAny = (v) => v === undefined || v === null || v === "" || v === "any";
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const fullName = (u) =>
  u ? `${u.firstName || ""} ${u.lastName || ""}`.trim() || u.username || u.email || "" : "";

const parseDate = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

const ZAGREB = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Zagreb",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const zagrebParts = (d) => {
  if (!d) return null;
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return null;
  return Object.fromEntries(ZAGREB.formatToParts(dt).map((x) => [x.type, x.value]));
};
/** dd/MM/yyyy HH:mm in Europe/Zagreb. */
const zagrebShort = (d) => {
  const p = zagrebParts(d);
  return p ? `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}` : null;
};
/** yyyy-MM-ddTHH:mm in Europe/Zagreb (sortable wall time). */
const zagrebIso = (d) => {
  const p = zagrebParts(d);
  return p ? `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}` : null;
};

const parseFilters = (raw) => {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
};

/* ------------------------------------------------------- filter predicates */

const asArray = (v) => (Array.isArray(v) ? v.map(String) : []);
const asString = (v) => (typeof v === "string" ? v : "");
const asRange = (v) =>
  v && typeof v === "object" && !Array.isArray(v) && "min" in v ? v : { min: "", max: "" };

const pills = (selected, actual) =>
  !asArray(selected).length || (actual != null && asArray(selected).includes(String(actual)));
/** A pill on a list-valued column: any overlap matches (EXISTS semantics, §2.1). */
const pillsAny = (selected, actuals) =>
  !asArray(selected).length || (actuals || []).some((a) => asArray(selected).includes(String(a)));
const select = (selected, actual) => isAny(asString(selected)) || asString(selected) === String(actual ?? "");
const text = (query, ...actuals) => {
  const q = asString(query).trim().toLowerCase();
  return !q || actuals.some((a) => String(a || "").toLowerCase().includes(q));
};
const tri = (state, actual) => {
  const s = asString(state) || "any";
  return s === "any" || (s === "yes") === Boolean(actual);
};
/** Inclusive range; an empty bound adds no constraint; a missing value only fails a set bound. */
const range = (value, r) => {
  const { min, max } = asRange(r);
  if (min === "" && max === "") return true;
  if (value === null || value === undefined) return false;
  return (min === "" || Number(value) >= Number(min)) && (max === "" || Number(value) <= Number(max));
};
/** { start, end } date-range filter on a yyyy-MM-dd… string. */
const dateRange = (value, r) => {
  if (!r || typeof r !== "object" || !("start" in r)) return true;
  if (!r.start && !r.end) return true;
  if (!value) return false;
  const v = String(value).slice(0, 10);
  return (!r.start || v >= r.start) && (!r.end || v <= r.end);
};

/* ------------------------------------------------------------------- scope */

/**
 * Organizations in scope: an organizer / manager reads their own; a super
 * admin reads everything or the chosen companies / organizations.
 * Returns null for "no constraint".
 */
async function scopeOrganizationIds(scope, filters = {}) {
  const Organizations = mongoose.model("Organizations");
  let allowed = scope.isSuperAdmin
    ? scope.organizations
      ? scope.organizations.map(String)
      : null
    : (scope.organizations || []).map(String);

  // A scope filter is a pill list on some pages and a single select on others.
  const ids = (v) => (Array.isArray(v) ? v.map(String) : isAny(v) ? [] : [String(v)]);
  const companies = scope.isSuperAdmin ? ids(filters.company).filter((c) => ObjectId.isValid(c)) : [];
  if (companies.length) {
    const orgs = await Organizations.find({ creator: { $in: companies.map((c) => new ObjectId(c)) } })
      .select("_id")
      .lean();
    const inCompany = orgs.map((o) => String(o._id));
    allowed = allowed ? allowed.filter((id) => inCompany.includes(id)) : inCompany;
  }

  // Organization and venue are the same record in Pleis: each narrows on its own (AND).
  for (const picked of [ids(filters.organization), ids(filters.venue)].map((l) => l.filter((o) => ObjectId.isValid(o)))) {
    if (picked.length) allowed = allowed ? allowed.filter((id) => picked.includes(id)) : picked;
  }

  return allowed ? allowed.map((id) => new ObjectId(id)) : null;
}

/** Organization → { name, venue, companyId, companyName }. */
async function loadOrganizations(orgIds) {
  const ids = [...new Set(orgIds.filter(Boolean).map(String))];
  if (!ids.length) return new Map();
  const orgs = await mongoose
    .model("Organizations")
    .find({ _id: { $in: ids } })
    .select("basicInfo.name location.city location.fullAddress creator")
    .lean();
  const companyIds = [...new Set(orgs.map((o) => String(o.creator || "")).filter(Boolean))];
  const companies = await mongoose
    .model("User")
    .find({ _id: { $in: companyIds } })
    .select("companyDetails.name firstName lastName")
    .lean();
  const companyName = new Map(companies.map((c) => [String(c._id), c.companyDetails?.name || fullName(c)]));
  return new Map(
    orgs.map((o) => {
      const name = o.basicInfo?.name || String(o._id);
      const city = o.location?.city;
      return [
        String(o._id),
        {
          id: String(o._id),
          name,
          venue: city ? `${name} — ${city}` : name,
          companyId: o.creator ? String(o.creator) : null,
          companyName: o.creator ? companyName.get(String(o.creator)) || "" : "",
        },
      ];
    }),
  );
}

/** Scope options for the filter panel (company / organization / venue). */
async function scopeFacets(scope, orgIdsInData) {
  const orgs = await loadOrganizations(orgIdsInData);
  const list = [...orgs.values()].sort((a, b) => a.name.localeCompare(b.name));
  const out = {
    organization: list.map((o) => ({ value: o.id, label: o.name, companyId: o.companyId || undefined })),
    venue: list.map((o) => ({ value: o.id, label: o.venue, companyId: o.companyId || undefined })),
  };
  if (scope.isSuperAdmin) {
    const seen = new Map();
    list.forEach((o) => o.companyId && !seen.has(o.companyId) && seen.set(o.companyId, o.companyName || o.companyId));
    out.company = [...seen.entries()]
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }
  return out;
}

/* ------------------------------------------------------------------ ledger */

// Ledger payoutStatus → the module pages' settlement vocabulary.
const SETTLEMENT_OF = { HELD: "HELD", PENDING: "PENDING", PAID: "SETTLED", EXCLUDED: "EXCLUDED" };

/**
 * The purchase row of each record (one paid capture per order), plus its
 * reverse rows. Map orderId → { purchase, refunds[] }.
 */
async function loadLedgerByOrder(module, orderIds) {
  const ids = orderIds.filter(Boolean);
  if (!ids.length) return new Map();
  const rows = await PaymentLedgerEntry.find({ module, orderId: { $in: ids } })
    .select(
      "orderId transactionType status payoutStatus paymentChannel fiscalizationStatus statementId payoutBatchId providerTransactionId confirmationNumber amountCents grossCents capturedCents organizerNetCents commissionCents serviceFeeCents rates exclusionReason payoutEligibleAt capturedAt refundedBaseCents",
    )
    .sort({ capturedAt: 1 })
    .lean();
  const map = new Map();
  for (const r of rows) {
    const key = String(r.orderId);
    if (!map.has(key)) map.set(key, { purchase: null, refunds: [], others: [] });
    const slot = map.get(key);
    const type = r.transactionType || "";
    if (/_refund$/.test(type)) slot.refunds.push(r);
    // Reservation commission / penalty rows share the reservation's orderId: never the purchase.
    else if (type && !/_purchase$|_payment$/.test(type)) slot.others.push(r);
    else if (!slot.purchase) slot.purchase = r;
  }
  return map;
}

const settlementOf = (ledger) => (ledger?.purchase ? SETTLEMENT_OF[ledger.purchase.payoutStatus] || null : null);
/** Settlement filter values → ledger payoutStatus values. */
const payoutStatusesOf = (values) =>
  values.flatMap((v) => Object.entries(SETTLEMENT_OF).filter(([, label]) => label === v).map(([raw]) => raw));

/** $lookup of a record's purchase row in the ledger → `_purchase` (only added when a filter needs it). */
function ledgerLookup(module, localField = "_id") {
  return [
    {
      $lookup: {
        from: PaymentLedgerEntry.collection.name,
        localField,
        foreignField: "orderId",
        pipeline: [
          { $match: { module, transactionType: { $not: /_refund$|_commission$|_penalty$/ } } },
          { $sort: { capturedAt: 1 } },
          { $limit: 1 },
          {
            $project: {
              payoutStatus: 1,
              paymentChannel: 1,
              payoutBatchId: 1,
              fiscalizationStatus: 1,
              exclusionReason: 1,
              serviceFeeCents: 1,
              rates: 1,
              status: 1,
            },
          },
        ],
        as: "_ledger",
      },
    },
    { $set: { _purchase: { $first: "$_ledger" } } },
  ];
}

/* ---------------------------------------------------------- query building */

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Case-insensitive "contains" regex of a text filter or the search box. */
const rx = (q) => new RegExp(escapeRegex(String(q).trim()), "i");
const hasText = (v) => Boolean(asString(v).trim());
/** A select value, or null for Any. */
const one = (v) => (isAny(asString(v)) ? null : asString(v));
/** Both stored forms of an id (snapshots keep ObjectIds, some keep strings). */
const idForms = (id) => (ObjectId.isValid(String(id)) ? [new ObjectId(String(id)), String(id)] : [String(id)]);
const idsIn = (ids) => ids.flatMap(idForms);

/** Tri-state filter: the clause for yes, its negation for no, null for any. */
const triClause = (state, yes) => {
  const s = asString(state) || "any";
  if (s === "any") return null;
  return s === "yes" ? yes : { $nor: [yes] };
};

/** Inclusive range on an aggregation expression; a missing value fails a set bound. */
function rangeExpr(expr, r) {
  const { min, max } = asRange(r);
  const lo = min === "" || Number.isNaN(Number(min)) ? null : Number(min);
  const hi = max === "" || Number.isNaN(Number(max)) ? null : Number(max);
  if (lo === null && hi === null) return null;
  const v = { $ifNull: [expr, null] };
  const parts = [{ $ne: [v, null] }];
  if (lo !== null) parts.push({ $gte: [v, lo] });
  if (hi !== null) parts.push({ $lte: [v, hi] });
  return { $expr: { $and: parts } };
}

/** Users whose name, username or email contains the text (for actor / owner filters and search). */
async function userIdsMatching(q, limit = 2000) {
  if (!hasText(q)) return [];
  const pattern = escapeRegex(String(q).trim());
  const r = new RegExp(pattern, "i");
  const users = await mongoose
    .model("User")
    .find({
      $or: [
        { firstName: r },
        { lastName: r },
        { username: r },
        { email: r },
        {
          $expr: {
            $regexMatch: {
              input: { $concat: [{ $ifNull: ["$firstName", ""] }, " ", { $ifNull: ["$lastName", ""] }] },
              regex: pattern,
              options: "i",
            },
          },
        },
      ],
    })
    .select("_id")
    .limit(limit)
    .lean();
  return users.map((u) => u._id);
}

/** AND of the non-null clauses, as one $match stage (or none). */
const matchStage = (clauses) => {
  const list = clauses.filter(Boolean);
  if (!list.length) return [];
  return [{ $match: list.length === 1 ? list[0] : { $and: list } }];
};

/* ------------------------------------------------------------- page + csv */

const latestOnlyOf = (query) => String(query.latestStateOnly ?? "true") !== "false";
const pageArgs = (query) => ({
  page: Math.max(1, parseInt(query.page, 10) || 1),
  limit: Math.min(200, Math.max(1, parseInt(query.limit, 10) || 20)),
});

/** A record's rows for the page: the newest only, or all of them newest first. */
const pickRows = (rows, latestOnly) => (latestOnly ? rows.slice(-1) : rows.slice().reverse());

/**
 * Reads records in sort order, CHUNK at a time, builds their rows and calls
 * `visit(rows)` for each record that keeps a row; stops when visit returns
 * true or after MAX_SCAN records.
 */
async function scanRecords({ Model, stages, sort, project, build, residual, latestOnly }, visit) {
  const cursor = Model.aggregate([...stages, { $sort: sort }, ...(project ? [{ $project: project }] : [])])
    .allowDiskUse(true)
    .cursor({ batchSize: CHUNK });
  let batch = [];
  let scanned = 0;
  let stopped = false;
  const flush = async () => {
    const built = await build(batch);
    batch = [];
    for (const rows of built) {
      const kept = pickRows(rows, latestOnly).filter((row) => !residual || residual(row));
      if (kept.length && visit(kept)) return true;
    }
    return false;
  };
  try {
    for await (const doc of cursor) {
      batch.push(doc);
      scanned += 1;
      if (batch.length >= CHUNK && (await flush())) {
        stopped = true;
        break;
      }
      if (scanned >= MAX_SCAN) break;
    }
    if (!stopped && batch.length) stopped = await flush();
  } finally {
    await cursor.close().catch(() => {});
  }
  return { truncated: !stopped && scanned >= MAX_SCAN };
}

/**
 * One page of a module page.
 *
 * `stages` filter the records in Mongo; Mongo sorts them and cuts the page,
 * and `build(records)` joins the related collections for those records only
 * and returns each record's state rows (oldest first).
 *
 * `residual(row)` is the part of a filter no stored field holds (who made a
 * change, the state at an earlier change). The stages already narrow the
 * records to candidates; with a residual, the candidates are read in sort
 * order until the page is full, and `meta.exact` is false while more remain
 * (the total then counts the records found so far).
 */
async function pageOfRecords({ Model, stages, sort, project, query, build, residual }) {
  const { page, limit } = pageArgs(query);
  const latestOnly = latestOnlyOf(query);

  if (!residual) {
    const [counted, records] = await Promise.all([
      Model.aggregate([...stages, { $count: "n" }]).allowDiskUse(true),
      Model.aggregate([
        ...stages,
        { $sort: sort },
        { $skip: (page - 1) * limit },
        { $limit: limit },
        ...(project ? [{ $project: project }] : []),
      ]).allowDiskUse(true),
    ]);
    const total = counted[0]?.n || 0;
    const built = await build(records);
    return {
      rows: built.flatMap((rows) => pickRows(rows, latestOnly)),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)), exact: true },
    };
  }

  const skip = (page - 1) * limit;
  const picked = [];
  let found = 0;
  let hasMore = false;
  const { truncated } = await scanRecords({ Model, stages, sort, project, build, residual, latestOnly }, (rows) => {
    found += 1;
    if (found <= skip) return false;
    if (picked.length < limit) {
      picked.push(rows);
      return false;
    }
    hasMore = true;
    return true;
  });
  return {
    rows: picked.flat(),
    meta: {
      page,
      limit,
      total: found,
      totalPages: hasMore ? page + 1 : Math.max(1, Math.ceil(found / limit)),
      exact: !hasMore,
      truncated,
    },
  };
}

/** Every row of the filter (CSV export), records in sort order, up to MAX_SCAN records. */
async function allRows(args) {
  const rows = [];
  await scanRecords({ ...args, latestOnly: latestOnlyOf(args.query) }, (kept) => {
    rows.push(...kept);
    return false;
  });
  return rows;
}

const csvCell = (v) => {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
/** columns: [header, (row) => value][] */
// UTF-8 with a byte-order mark and CRLF rows: without the mark Excel reads the file as ANSI and
// garbles č, ć, š, ž, đ and € (Q&A-3, CSV encoding).
const toCsv = (rows, columns) =>
  `\uFEFF${[columns.map(([h]) => csvCell(h)).join(","), ...rows.map((r) => columns.map(([, fn]) => csvCell(fn(r))).join(","))].join(
    "\r\n",
  )}\r\n`;

/** Mongo clause for the date basis: { field: { $gte, $lte } } or null. */
function dateClause(field, query) {
  if (!field) return null;
  const from = parseDate(query.from);
  const to = parseDate(query.to);
  if (!from && !to) return null;
  return { [field]: { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } };
}

/** In-memory date check for timestamps that are not stored columns. */
function inDateWindow(value, query) {
  const from = parseDate(query.from);
  const to = parseDate(query.to);
  if (!from && !to) return true;
  if (!value) return false;
  const t = new Date(value).getTime();
  return (!from || t >= from.getTime()) && (!to || t <= to.getTime());
}

module.exports = {
  ObjectId,
  MAX_SCAN,
  CHUNK,
  isAny,
  round2,
  fullName,
  parseDate,
  zagrebShort,
  zagrebIso,
  parseFilters,
  asArray,
  asString,
  asRange,
  pills,
  pillsAny,
  select,
  text,
  tri,
  range,
  dateRange,
  scopeOrganizationIds,
  loadOrganizations,
  scopeFacets,
  loadLedgerByOrder,
  settlementOf,
  payoutStatusesOf,
  SETTLEMENT_OF,
  ledgerLookup,
  escapeRegex,
  rx,
  hasText,
  one,
  idForms,
  idsIn,
  triClause,
  rangeExpr,
  userIdsMatching,
  matchStage,
  latestOnlyOf,
  pageArgs,
  pageOfRecords,
  allRows,
  toCsv,
  dateClause,
  inDateWindow,
};
