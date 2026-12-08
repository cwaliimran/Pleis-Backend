/**
 * Wallet > Transaction history (Requirement Set #63, #64; Billko v3.5 §10.2, §14.1).
 *
 * One list of the guest's own transactions, newest first:
 *   payment   a purchase through Pleis or at the venue (ledger *_purchase row),
 *             what left the guest's card / cash, with the voucher part beside it
 *   refund    an approved or processing refund (ledger *_refund row), with its
 *             Refund ID; the voucher part returned is beside it, not in the amount
 *   points    a loyalty points movement (unified wallet transaction), as
 *             GET /app/transactions returns it
 *
 * Money rows carry domainType + entityId (the order id) like points rows do, so the
 * app's documents block (GET /app/fiscal-documents/by-transaction/:orderId) loads
 * the documents of either kind of row.
 */
const mongoose = require("mongoose");
const { generateMeta } = require("@utils/responseUtil");
const { getFullImageUrl } = require("../../../../helperUtils/imageHelper");
const PaymentLedgerEntry = require("../../../../commonModules/paymentsIntegrations/ledger/PaymentLedgerEntry.model");
const unifiedRepo = require("../repositories/unifiedTransactionsRepository");
const { formatTransactionItem } = require("../formatter/formatTransactionItems");

const PURCHASE_TYPES = ["ordering_purchase", "reservation_purchase", "ticketing_purchase"];
const REFUND_TYPES = ["ordering_refund", "reservation_refund", "ticketing_refund"];
const DOMAIN_OF = { ORDERING: "menuorders", RESERVATION: "userreservations", TICKETING: "ticketingorders" };
const KINDS = ["all", "payments", "points"];
const MAX_LIMIT = 50;

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Purchases that were captured (later refunded or not); refunds approved or still at Monri. Chargebacks stay out. */
function ledgerMatch(userId, extra = []) {
  return {
    user: userId,
    $or: [
      { transactionType: { $in: PURCHASE_TYPES }, status: { $in: ["completed", "refunded"] } },
      {
        transactionType: { $in: REFUND_TYPES },
        status: { $in: ["completed", "pending", "awaiting_confirmation"] },
        "refund.channel": { $ne: "chargeback" },
      },
    ],
    ...(extra.length ? { $and: [{ $or: extra }] } : {}),
  };
}

/** Search: refund number, order reference (ORD-… / RSV-…), venue or event name; points by description. */
async function keywordFilters(userId, keyword) {
  if (!keyword) return { ledger: [], points: null };
  const db = mongoose.connection;
  const rx = new RegExp(escapeRegex(keyword.trim()), "i");
  const [orders, reservations, organizations, events] = await Promise.all([
    db.collection("menuorders").find({ user: userId, orderNumber: rx }).project({ _id: 1 }).limit(200).toArray(),
    db.collection("userreservations").find({ user: userId, bookingId: rx }).project({ _id: 1 }).limit(200).toArray(),
    db.collection("organizations").find({ "basicInfo.name": rx }).project({ _id: 1 }).limit(200).toArray(),
    db.collection("events").find({ "basicInfo.title": rx }).project({ _id: 1 }).limit(200).toArray(),
  ]);
  const ticketOrders = events.length
    ? await db.collection("ticketingorders").find({ user: userId, event: { $in: events.map((e) => e._id) } }).project({ _id: 1 }).limit(200).toArray()
    : [];
  const orderIds = [...orders, ...reservations, ...ticketOrders].map((o) => o._id);
  const ledger = [{ "refund.number": rx }];
  if (orderIds.length) ledger.push({ orderId: { $in: orderIds } });
  if (organizations.length) ledger.push({ organization: { $in: organizations.map((o) => o._id) } });
  return { ledger, points: rx };
}

/** Order reference, title and venue of each money row, read in a few batched queries. */
async function enrichLedgerRows(rows) {
  const db = mongoose.connection;
  const idsOf = (module) => rows.filter((r) => r.module === module && r.orderId).map((r) => oid(r.orderId));
  const [orders, reservations, ticketOrders, organizations] = await Promise.all([
    db.collection("menuorders").find({ _id: { $in: idsOf("ORDERING") } }).project({ orderNumber: 1 }).toArray(),
    db.collection("userreservations").find({ _id: { $in: idsOf("RESERVATION") } }).project({ bookingId: 1, partySize: 1 }).toArray(),
    db.collection("ticketingorders").find({ _id: { $in: idsOf("TICKETING") } }).project({ event: 1 }).toArray(),
    db
      .collection("organizations")
      .find({ _id: { $in: [...new Set(rows.map((r) => String(r.organization || "")).filter(Boolean))].map(oid) } })
      .project({ "basicInfo.name": 1, "basicInfo.media.logo": 1 })
      .toArray(),
  ]);
  const events = await db
    .collection("events")
    .find({ _id: { $in: ticketOrders.map((t) => t.event).filter(Boolean) } })
    .project({ "basicInfo.title": 1 })
    .toArray();
  const byId = (list) => new Map(list.map((d) => [String(d._id), d]));
  return {
    orders: byId(orders),
    reservations: byId(reservations),
    ticketOrders: byId(ticketOrders),
    events: byId(events),
    organizations: byId(organizations),
  };
}

function moneyRow(r, maps) {
  const isRefund = REFUND_TYPES.includes(r.transactionType);
  const orderKey = String(r.orderId || "");
  const org = maps.organizations.get(String(r.organization || ""));
  const logo = org?.basicInfo?.media?.logo ? getFullImageUrl(org.basicInfo.media.logo) : null;

  let orderReference = "";
  let title = "";
  let partySize = null;
  if (r.module === "ORDERING") orderReference = maps.orders.get(orderKey)?.orderNumber || "";
  if (r.module === "RESERVATION") {
    const res = maps.reservations.get(orderKey);
    orderReference = res?.bookingId || "";
    partySize = res?.partySize ?? null;
  }
  if (r.module === "TICKETING") {
    const event = maps.events.get(String(maps.ticketOrders.get(orderKey)?.event || ""));
    title = event?.basicInfo?.title || "";
  }

  // Money that moved on the card / at the venue; the voucher part is shown beside it.
  let cardCents;
  let voucherCents;
  if (isRefund) {
    cardCents = Math.abs(Number(r.amountCents || 0));
    voucherCents = Number(r.refund?.voucherReleasedCents || 0);
  } else {
    voucherCents = Number(r.voucherAppliedCents || 0);
    cardCents = r.capturedCents != null ? Number(r.capturedCents) : Number(r.amountCents || 0) - voucherCents;
  }
  const voucherOnly = cardCents <= 0 && voucherCents > 0;
  const shownCents = voucherOnly ? voucherCents : cardCents;

  let status = "completed";
  if (isRefund && r.status !== "completed") status = "processing";
  if (!isRefund && r.status === "refunded") status = "refunded";
  else if (!isRefund && Number(r.refundedBaseCents || 0) > 0) status = "partly_refunded";

  return {
    _id: r._id,
    rowType: isRefund ? "refund" : "payment",
    module: r.module,
    domainType: DOMAIN_OF[r.module] || null,
    entityId: r.orderId ? String(r.orderId) : null,
    createdAt: r.createdAt,
    currency: r.currency || "EUR",
    // Signed from the guest's side: a payment goes out, a refund comes back.
    amount: (isRefund ? 1 : -1) * (shownCents / 100),
    cardAmount: cardCents / 100,
    voucherAmount: voucherCents / 100,
    paymentMethod: voucherOnly ? "voucher" : r.paymentMethod || null,
    paymentChannel: r.paymentChannel || null,
    cardBrand: r.cardBrand || null,
    cardLast4: r.cardLast4 || null,
    orderReference,
    title,
    partySize,
    refundNumber: isRefund ? r.refund?.number || null : null,
    cancelFeeAmount: isRefund ? Number(r.refund?.guestRetainedCents || 0) / 100 : 0,
    status,
    organization: org
      ? { _id: org._id, basicInfo: { name: org.basicInfo?.name || "", media: { logo } } }
      : null,
  };
}

async function listWalletHistory({ userId, page = 1, limit = 10, kind = "all", keyword = "" }) {
  const user = oid(userId);
  const size = Math.min(Math.max(Number(limit) || 10, 1), MAX_LIMIT);
  const current = Math.max(Number(page) || 1, 1);
  const scope = KINDS.includes(kind) ? kind : "all";
  const search = await keywordFilters(user, String(keyword || "").trim());

  const lMatch = ledgerMatch(user, search.ledger);
  const pMatch = { user, ...(search.points ? { description: search.points } : {}) };
  const withLedger = scope !== "points";
  const withPoints = scope !== "payments";

  const ledgerIds = [{ $match: lMatch }, { $project: { _id: 1, at: "$createdAt", src: { $literal: "ledger" } } }];
  const pointIds = [{ $match: pMatch }, { $project: { _id: 1, at: "$createdAt", src: { $literal: "points" } } }];
  const pipeline = withLedger ? [...ledgerIds] : [{ $match: { _id: null } }];
  if (withPoints) pipeline.push({ $unionWith: { coll: "unifiedwallettransactions", pipeline: pointIds } });
  pipeline.push({ $sort: { at: -1, _id: -1 } }, { $skip: (current - 1) * size }, { $limit: size });

  const { UnifiedWalletTransactions } = require("@UnifiedWalletTransactionsModel");
  const [page_, ledgerTotal, pointsTotal] = await Promise.all([
    PaymentLedgerEntry.aggregate(pipeline),
    withLedger ? PaymentLedgerEntry.countDocuments(lMatch) : 0,
    withPoints ? UnifiedWalletTransactions.countDocuments(pMatch) : 0,
  ]);

  const ledgerPageIds = page_.filter((p) => p.src === "ledger").map((p) => p._id);
  const pointPageIds = page_.filter((p) => p.src === "points").map((p) => p._id);
  const [ledgerRows, pointRows] = await Promise.all([
    ledgerPageIds.length ? PaymentLedgerEntry.find({ _id: { $in: ledgerPageIds } }).lean() : [],
    pointPageIds.length ? unifiedRepo.getTransactionsWithFilters({ _id: { $in: pointPageIds } }, 0, pointPageIds.length) : [],
  ]);
  const maps = await enrichLedgerRows(ledgerRows);
  const byId = new Map([
    ...ledgerRows.map((r) => [String(r._id), moneyRow(r, maps)]),
    ...pointRows.map((r) => [String(r._id), { ...formatTransactionItem(r), rowType: "points" }]),
  ]);
  const items = page_.map((p) => byId.get(String(p._id))).filter(Boolean);
  return { items, meta: generateMeta(current, size, ledgerTotal + pointsTotal) };
}

module.exports = { listWalletHistory, moneyRow, PURCHASE_TYPES, REFUND_TYPES };
