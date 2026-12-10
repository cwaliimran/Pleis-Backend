/**
 * The lines a refund can pick (Monri v1.9 §6.3, §6.10; prototype v12.8 refund dialog):
 * order lines (items and combos) for ordering, tickets for ticketing.
 *
 * The server prices the picked lines; the dialog never sends an amount for
 * items mode. A line refunded by an earlier attempt (approved or still in
 * flight) cannot be picked again.
 */
const RefundAttempt = require("./RefundAttempt.model");
const { refuse } = require("./refundEligibility");

const cents = (euros) => Math.round(Number(euros || 0) * 100);
const LIVE_ATTEMPT = ["pending", "waiting_live_switch", "retry", "unknown", "approved"];

/** lineId → quantity already refunded (or being refunded). */
async function refundedQuantities(originalId) {
  const attempts = await RefundAttempt.find({ originalEntryId: originalId, status: { $in: LIVE_ATTEMPT } })
    .select("items mode amounts.closes")
    .lean();
  const used = new Map();
  for (const a of attempts) {
    for (const it of a.items || []) {
      used.set(String(it.lineId), (used.get(String(it.lineId)) || 0) + Number(it.quantity || 0));
    }
  }
  return used;
}

function orderingLines(order) {
  const lines = [];
  for (const it of order?.items || []) {
    const snap = it.menuItemSnapShot || {};
    lines.push({
      lineId: String(it._id),
      kind: "item",
      title: snap.title || "Item",
      quantity: Number(it.quantity || 0),
      unitCents: cents(it.unitFinalPrice ?? it.unitPrice),
    });
  }
  for (const c of order?.combos || []) {
    const snap = c.comboSnapShot || {};
    lines.push({
      lineId: String(c._id),
      kind: "combo",
      title: snap.title || snap.name || "Combo",
      quantity: Number(c.quantity || 0),
      unitCents: cents(c.unitFinalPrice ?? c.unitPrice),
    });
  }
  return lines;
}

/**
 * Tickets of a purchase. The ticket total (captured − service fee) is shared
 * over the tickets by their snapshot price, so a promo or a stale snapshot
 * still adds up to what was charged; the last ticket takes the rounding rest.
 */
function ticketLines(bookings, original) {
  const total = Math.max(
    0,
    Math.round(Number(original.capturedCents ?? original.amountCents ?? 0)) - Math.round(Number(original.serviceFeeCents || 0)),
  );
  const sorted = [...bookings].sort((a, b) => String(a._id).localeCompare(String(b._id)));
  const weights = sorted.map((b) => Math.max(0, Number(b.ticket?.snapshot?.price ?? 0)) || 1);
  const sum = weights.reduce((n, w) => n + w, 0) || 1;
  let given = 0;
  return sorted.map((b, i) => {
    const value = i === sorted.length - 1 ? total - given : Math.floor((total * weights[i]) / sum);
    given += value;
    const holder = b.ticket?.protectionUserDetails || {};
    return {
      lineId: String(b._id),
      kind: "ticket",
      title: b.ticket?.snapshot?.title || "Ticket",
      holder: [holder.firstName, holder.surName].filter(Boolean).join(" "),
      status: b.status,
      quantity: 1,
      unitCents: value,
    };
  });
}

/** Every line of the original with what is left to refund on it. */
async function linesOf(original) {
  let lines = [];
  if (original.module === "ORDERING") {
    const MenuOrders = require("@OrdersModel");
    const order = await MenuOrders.findById(original.orderId).select("items combos").lean();
    lines = orderingLines(order);
  } else if (original.module === "TICKETING") {
    const { TicketingBookings } = require("../../bookings/ticketings/TicketingBookings");
    const bookings = await TicketingBookings.find({ order: original.orderId })
      .select("ticket.snapshot.title ticket.snapshot.price ticket.protectionUserDetails status refund")
      .lean();
    lines = ticketLines(bookings, original);
  } else {
    return [];
  }
  const used = await refundedQuantities(original._id);
  return lines.map((l) => {
    const refundedQuantity = Math.min(l.quantity, used.get(l.lineId) || 0);
    return { ...l, refundedQuantity, refundableQuantity: l.quantity - refundedQuantity };
  });
}

/**
 * Price the picked lines. items: [{ lineId, quantity }] (tickets: quantity 1).
 * Returns { amountCents, items } with the stored shape of RefundAttempt.items.
 */
async function priceItems(original, picked = []) {
  if (!["ORDERING", "TICKETING"].includes(original.module)) refuse("items_not_supported", 400);
  const lines = await linesOf(original);
  const byId = new Map(lines.map((l) => [l.lineId, l]));
  const merged = new Map();
  for (const p of picked) {
    const id = String(p?.lineId || "");
    const qty = original.module === "TICKETING" ? 1 : Math.floor(Number(p?.quantity || 0));
    if (!id || !(qty > 0)) continue;
    merged.set(id, (merged.get(id) || 0) + qty);
  }
  if (!merged.size) refuse("no_items_selected", 400);
  const items = [];
  for (const [id, qty] of merged) {
    const line = byId.get(id);
    if (!line) refuse("item_not_in_purchase", 400, { lineId: id });
    if (qty > line.refundableQuantity) {
      refuse("item_already_refunded", 409, { lineId: id, refundableQuantity: line.refundableQuantity });
    }
    items.push({ lineId: id, title: line.title, quantity: qty, amountCents: qty * line.unitCents });
  }
  return { amountCents: items.reduce((n, it) => n + it.amountCents, 0), items };
}

module.exports = { linesOf, priceItems, orderingLines, ticketLines, refundedQuantities };
