#!/usr/bin/env node
/**
 * Money flows v17 — cent-exact fixtures (plan 08-testing-runbook.md §4).
 * Pure: no database, no network. Grows with each phase. Prints ALL PASS.
 *
 *   node backend/scripts/verifyMoneyFlowsV17.js
 *
 * Phase 1: original rows of Payout v16 §4.2 (fee model at write time),
 * half-up per component (§4.3), rate resolution, the stored-split reader.
 * Phase 2: reverse rows by cause (Payout v16 §2.4, §2.5; plan 02-refunds §6).
 */
const path = require("path");
const LEDGER = path.join(__dirname, "..", "commonModules", "paymentsIntegrations", "ledger");
const fee = require(path.join(LEDGER, "feeModel"));
const { resolveRates } = require(path.join(LEDGER, "rateResolver"));
const { storedSplit, eurToCents } = require(path.join(LEDGER, "ledgerV17"));
const refunds = require(path.join(LEDGER, "..", "refunds", "refundAmounts"));

let failures = 0;
let checks = 0;
const eq = (label, actual, expected) => {
  checks += 1;
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `\n      expected ${JSON.stringify(expected)}\n      actual   ${JSON.stringify(actual)}`}`);
};
const pick = (row) => ({
  commission: row.commissionCents,
  processing: row.processingFeeCents,
  serviceFee: row.serviceFeeCents,
  gateway: row.gatewayCostCents,
  captured: row.capturedCents,
  organizerNet: row.organizerNetCents,
  pleisNet: row.pleisNetCents,
});

// Spec rates (runbook §4): ordering 5 %, reservations 6 %, ticketing 6 %,
// processing 1.5 %, gateway 1 %.
const ORD = { commission: 0.05, processing: 0.015, gateway: 0.01 };
const TIX = { commission: 0.06, processing: 0, gateway: 0.01 };
const RES = { commission: 0.06, processing: 0.015, gateway: 0.01, floorCents: 200, capCents: 1500 };

console.log("— §4.3 rounding: half-up per component, integer basis points");
eq("1.5 % of 53.00 = 0.80 (never 0.79)", fee.pct(5300, 0.015), 80);
eq("1.5 % given as percent 1.5", fee.pct(5300, 1.5), 80);
eq("1 % of 21.63 = 0.22", fee.pct(2163, 0.01), 22);
eq("3 % of 2.50 = 0.08 (0.075 up)", fee.pct(250, 0.03), 8);
eq("negative amount keeps its sign: 1 % of −97.00 = −0.97", fee.pct(-9700, 0.01), -97);
eq("eurToCents(3.675) = 368 (binary float trap)", eurToCents(3.675), 368);
eq("eurToCents(0.175) = 18", eurToCents(0.175), 18);

console.log("\n— Payout v16 §4.2 original rows");
eq(
  "ordering 40.00 through Pleis → 37.40 / 2.20 / 0.40",
  pick(fee.orderingPurchase({ grossCents: 4000, rates: ORD })),
  { commission: 200, processing: 60, serviceFee: 0, gateway: 40, captured: 4000, organizerNet: 3740, pleisNet: 220 },
);
eq(
  "ordering 100.00 through Pleis → 93.50 / 5.50 / 1.00",
  pick(fee.orderingPurchase({ grossCents: 10000, rates: ORD })),
  { commission: 500, processing: 150, serviceFee: 0, gateway: 100, captured: 10000, organizerNet: 9350, pleisNet: 550 },
);
eq(
  "ticket 20.00 + service fee 1.63 → 18.80 / 2.61 / 0.22",
  pick(fee.ticketingPurchase({ ticketPriceCents: 2000, serviceFeeCents: 163, rates: TIX })),
  { commission: 120, processing: 0, serviceFee: 163, gateway: 22, captured: 2163, organizerNet: 1880, pleisNet: 261 },
);
eq(
  "reservation prepayment 100.00 → 92.50 / 6.50 / 1.00 (commission 6 % on the row, 16.12.2026)",
  pick(fee.reservationPurchase({ prepaidCents: 10000, rates: RES })),
  { commission: 600, processing: 150, serviceFee: 0, gateway: 100, captured: 10000, organizerNet: 9250, pleisNet: 650 },
);
eq(
  "reservation prepayment written before 16.12.2026 → 98.50 / 0.50 / 1.00 (commission at check-in)",
  pick(fee.reservationPurchase({ prepaidCents: 10000, rates: RES, commissionOnPurchase: false })),
  { commission: 0, processing: 150, serviceFee: 0, gateway: 100, captured: 10000, organizerNet: 9850, pleisNet: 50 },
);
eq(
  "reservation prepayment 400.00 → commission capped at 15.00",
  fee.reservationPurchase({ prepaidCents: 40000, rates: RES }).commissionCents,
  1500,
);
eq(
  "off-app order 800.00 → nothing captured, organizer −40.00, Pleis +40.00",
  pick(fee.orderingPurchase({ grossCents: 80000, offApp: true, rates: ORD })),
  { commission: 4000, processing: 0, serviceFee: 0, gateway: 0, captured: 0, organizerNet: -4000, pleisNet: 4000 },
);

console.log("\n— Subscription v3.5 §1.1 bases (tip, voucher)");
eq(
  "order 40.00 + tip 4.00: tip carries processing, no commission",
  pick(fee.orderingPurchase({ grossCents: 4000, tipCents: 400, rates: ORD })),
  { commission: 200, processing: 66, serviceFee: 0, gateway: 44, captured: 4400, organizerNet: 4134, pleisNet: 222 },
);
eq(
  "order 20.00, voucher 15.00, tip 2.00: commission on 5.00, processing + gateway on captured 7.00",
  pick(fee.orderingPurchase({ grossCents: 2000, voucherCents: 1500, tipCents: 200, rates: ORD })),
  { commission: 25, processing: 11, serviceFee: 0, gateway: 7, captured: 700, organizerNet: 664, pleisNet: 29 },
);
eq(
  "fully voucher-funded 7.00: nothing captured, nothing charged",
  pick(fee.orderingPurchase({ grossCents: 700, voucherCents: 700, rates: ORD })),
  { commission: 0, processing: 0, serviceFee: 0, gateway: 0, captured: 0, organizerNet: 0, pleisNet: 0 },
);

console.log("\n— Payout v16 §2.2 / §2.5 reservation commission (row written in phase 6)");
eq("6 % of 100.00 = 6.00", fee.reservationCommissionCents({ prepaidCents: 10000, rates: RES }), 600);
eq("free reservation carries the floor 2.00", fee.reservationCommissionCents({ prepaidCents: 0, rates: RES }), 200);
eq("6 % of 400.00 = 24.00 capped at 15.00", fee.reservationCommissionCents({ prepaidCents: 40000, rates: RES }), 1500);
eq("penalty = 3 × commission (100.00 at 6 %) = 18.00", 3 * fee.reservationCommissionCents({ prepaidCents: 10000, rates: RES }), 1800);
eq(
  "reservation_commission row: captured 0, organizer −6.00, Pleis +6.00",
  pick(fee.reservationCommission({ prepaidCents: 10000, rates: RES })),
  { commission: 600, processing: 0, serviceFee: 0, gateway: 0, captured: 0, organizerNet: -600, pleisNet: 600 },
);
eq(
  "inside the free allowance: commission 0, flag set",
  (({ commissionCents, commissionWaivedByAllowance }) => ({ commissionCents, commissionWaivedByAllowance }))(
    fee.reservationCommission({ prepaidCents: 10000, rates: RES, waivedByAllowance: true }),
  ),
  { commissionCents: 0, commissionWaivedByAllowance: true },
);

console.log("\n— Subscription payment (Pleis revenue)");
eq(
  "subscription 102.64 → gateway 1.03, Pleis 101.61, organizer 0",
  pick(fee.subscriptionPayment({ amountCents: 10264, rates: { gateway: 0.01 } })),
  { commission: 0, processing: 0, serviceFee: 0, gateway: 103, captured: 10264, organizerNet: 0, pleisNet: 10161 },
);

console.log("\n— Invariant organizer_net + pleis_net + gateway_cost = captured, 2 000 random rows");
let invariantOk = true;
for (let i = 0; i < 2000; i += 1) {
  const gross = Math.floor(Math.random() * 100000);
  const tip = Math.floor(Math.random() * 2000);
  const voucher = Math.floor(Math.random() * gross);
  const rates = { commission: Math.random() * 0.2, processing: Math.random() * 0.05, gateway: Math.random() * 0.03 };
  try {
    fee.orderingPurchase({ grossCents: gross, tipCents: tip, voucherCents: voucher, rates });
    fee.orderingPurchase({ grossCents: gross, offApp: true, rates });
    fee.ticketingPurchase({ ticketPriceCents: gross, serviceFeeCents: tip, rates });
    fee.reservationPurchase({ prepaidCents: gross, rates: { ...rates, floorCents: tip, capCents: gross } });
    fee.reservationPurchase({ prepaidCents: gross, rates, commissionOnPurchase: false });
  } catch (err) {
    invariantOk = false;
    console.log(err.message);
    break;
  }
}
eq("invariant holds on every random row", invariantOk, true);

(async () => {
  console.log("\n— Rate resolution (platform defaults; no DB)");
  const gateway = { rate: 0.01, id: null };
  const platform = {
    orderingCommission: 5,
    ticketingCommission: 0.06,
    reservationCommission: 6,
    processingFee: 1.5,
    reservationCommissionFloor: 2,
    reservationCommissionCap: 15,
    tipCommission: 50, // retired: must be ignored
  };
  const ord = await resolveRates({ module: "ORDERING", platform, gateway });
  eq("ordering: percent inputs normalised, tip commission ignored", [ord.commission, ord.processing, ord.gateway, ord.floorCents], [0.05, 0.015, 0.01, null]);
  const tix = await resolveRates({ module: "TICKETING", platform, gateway });
  eq("ticketing: no processing fee", [tix.commission, tix.processing], [0.06, 0]);
  const res = await resolveRates({ module: "RESERVATION", platform, gateway });
  eq("reservations: floor / cap in cents", [res.commission, res.processing, res.floorCents, res.capCents], [0.06, 0.015, 200, 1500]);
  const sub = await resolveRates({ module: "SUBSCRIPTION", platform, gateway });
  eq("subscription: gateway only", [sub.commission, sub.processing, sub.gateway], [0, 0, 0.01]);

  console.log("\n— Stored split is read as is (never recomputed)");
  const stored = storedSplit({
    module: "ORDERING",
    amountCents: 4000,
    grossCents: 4000,
    capturedCents: 4000,
    commissionCents: 200,
    processingFeeCents: 60,
    gatewayCostCents: 40,
    organizerNetCents: 3740,
    pleisNetCents: 220,
    rates: { commission: 0.05 },
  });
  eq("stored row returns its own numbers", [stored.organizerNetCents, stored.pleisNetCents, stored.gatewayCostCents, stored.stored], [3740, 220, 40, true]);
  eq("row without stored split → null (caller falls back)", storedSplit({ module: "ORDERING", amountCents: 4000 }), null);


  console.log("\n— Phase 2: reverse rows by cause (Payout v16 §2.4, §2.5)");
  // A purchase row as the ledger stores it.
  const original = (module, split, extra = {}) => ({
    module,
    ...split,
    tipAmountCents: split.tipCents || 0,
    amountCents: split.capturedCents,
    rates: split.rates,
    ...extra,
  });
  const pair = (orig, rev) => ({
    organizer: orig.organizerNetCents + rev.organizerNetCents,
    pleis: orig.pleisNetCents + rev.pleisNetCents,
    monri: orig.gatewayCostCents + rev.gatewayCostCents,
  });
  const reverse = (r) => ({
    gross: r.row.grossCents,
    commission: r.row.commissionCents,
    processing: r.row.processingFeeCents,
    p2: r.refundProcessingFeeCents,
    organizerNet: r.row.organizerNetCents,
    gateway: r.row.gatewayCostCents,
    pleisNet: r.row.pleisNetCents,
  });

  const order40 = original("ORDERING", fee.orderingPurchase({ grossCents: 4000, rates: ORD }));
  const full40 = refunds.computeRefund({ original: order40, mode: "full", reasonCode: "customer_request" });
  eq("order 40.00 full, cause organizer: guest 40.00", full40.guestGetsCents, 4000);
  eq(
    "order 40.00 full, cause organizer: reverse row",
    reverse(full40),
    { gross: -4000, commission: -200, processing: 0, p2: 60, organizerNet: -3860, gateway: 40, pleisNet: -180 },
  );
  eq("order 40.00 full, cause organizer: over the pair organizer −1.20, Pleis +0.40, Monri 0.80", pair(order40, full40.row), { organizer: -120, pleis: 40, monri: 80 });
  eq("organizer is told it pays the processing fees of 1.20", full40.organizerCostCents, 120);

  const late40 = refunds.computeRefund({ original: order40, mode: "full", reasonCode: "late_capture" });
  eq("same order, cause pleis: organizer_net −37.40", late40.row.organizerNetCents, -3740);
  eq("cause pleis over the pair: organizer 0, Pleis −0.80", [pair(order40, late40.row).organizer, pair(order40, late40.row).pleis], [0, -80]);

  const order42 = original("ORDERING", fee.orderingPurchase({ grossCents: 4000, tipCents: 200, rates: ORD }));
  const item8 = refunds.computeRefund({ original: order42, mode: "items", amountCents: 800, reasonCode: "customer_request" });
  eq("item 8.00, cause organizer: guest 8.00, tip stays", [item8.guestGetsCents, item8.tipCents, item8.closes], [800, 0, false]);
  eq(
    "item 8.00: organizer −0.24, Pleis +0.08, Monri 0.16 against its slice",
    {
      organizer: 800 - 40 - 12 + item8.row.organizerNetCents,
      pleis: 40 + 12 - 8 + item8.row.pleisNetCents,
      monri: 8 + item8.row.gatewayCostCents,
    },
    { organizer: -24, pleis: 8, monri: 16 },
  );
  const prior8 = { baseCents: 800, commissionCents: 40, processingCents: 0, tipCents: 0 };
  let refused = null;
  try {
    refunds.computeRefund({ original: order42, prior: prior8, mode: "amount", amountCents: 3300, reasonCode: "goodwill" });
  } catch (e) {
    refused = [e.code, e.details.maxCents];
  }
  eq("partial above what is left without the tip is refused (max 32.00)", refused, ["refund_exceeds_refundable", 3200]);
  const rest = refunds.computeRefund({ original: order42, prior: prior8, mode: "full", reasonCode: "goodwill" });
  eq("closing refund: rest 34.00 incl. tip 2.00, commission rest 1.60", [rest.C, rest.tipCents, rest.commissionC, rest.closes], [3400, 200, 160, true]);
  eq("two refunds return the whole commission", item8.commissionC + rest.commissionC, order42.commissionCents);

  const voucherOrder = original("ORDERING", fee.orderingPurchase({ grossCents: 4000, voucherCents: 1000, rates: ORD }));
  const vFull = refunds.computeRefund({ original: voucherOrder, mode: "full", reasonCode: "order_rejected_after_capture" });
  eq("voucher 10.00 + card 30.00, full: card 30.00, voucher 10.00 released, commission 1.50", [vFull.cardCents, vFull.voucherReleasedCents, vFull.commissionC], [3000, 1000, 150]);

  const prepaid = original("RESERVATION", fee.reservationPurchase({ prepaidCents: 10000, rates: RES }));
  const guestCancel = refunds.computeRefund({ original: prepaid, mode: "full", reasonCode: "reservation_cancelled_in_window" });
  eq("prepayment 100.00, guest in window: guest 97.00, cancel fee 3.00", [guestCancel.guestGetsCents, guestCancel.guestRetainedCents], [9700, 300]);
  eq("guest in window over the pair: organizer 0, Pleis +1.03, Monri 1.97", pair(prepaid, guestCancel.row), { organizer: 0, pleis: 103, monri: 197 });
  const orgCancel = refunds.computeRefund({ original: prepaid, mode: "full", reasonCode: "reservation_cancelled_by_organizer" });
  eq("organizer cancels prepayment 100.00: guest 100.00, organizer pays 3.00", [orgCancel.guestGetsCents, pair(prepaid, orgCancel.row).organizer], [10000, -300]);
  // Client call 16.12.2026: the refund gives the commission of the prepayment row back.
  eq(
    "guest cancel row: gross −97.00, commission −6.00, processing −1.50, organizer −92.50, Pleis −5.47",
    pick(guestCancel.row),
    { commission: -600, processing: -150, serviceFee: 0, gateway: 97, captured: -9700, organizerNet: -9250, pleisNet: -547 },
  );
  const penaltyRow = refunds.reservationPenaltyRow({ prepaidCents: 10000, rates: RES });
  eq(
    "organizer cancel row: gross −100.00, commission −6.00, organizer −95.50 (−113.50 with the 18.00 penalty row)",
    [pick(orgCancel.row), orgCancel.row.organizerNetCents + penaltyRow.organizerNetCents],
    [{ commission: -600, processing: 0, serviceFee: 0, gateway: 100, captured: -10000, organizerNet: -9550, pleisNet: -550 }, -11350],
  );
  eq(
    "organizer cancel payout: Pleis 19.00, organizer −21.00, Monri 2.00",
    {
      pleis: prepaid.pleisNetCents + orgCancel.row.pleisNetCents + penaltyRow.pleisNetCents,
      organizer: prepaid.organizerNetCents + orgCancel.row.organizerNetCents + penaltyRow.organizerNetCents,
      monri: prepaid.gatewayCostCents + orgCancel.row.gatewayCostCents,
    },
    { pleis: 1900, organizer: -2100, monri: 200 },
  );
  const oldPrepaid = original("RESERVATION", fee.reservationPurchase({ prepaidCents: 10000, rates: RES, commissionOnPurchase: false }));
  eq(
    "prepayment written before 16.12.2026: its refund returns no commission (its own row is netted out)",
    refunds.computeRefund({ original: oldPrepaid, mode: "full", reasonCode: "reservation_cancelled_in_window" }).commissionC,
    0,
  );
  eq("penalty at 6 %: 3 × 6.00 = 18.00", refunds.reservationPenaltyCents({ prepaidCents: 10000, rates: RES }), 1800);
  eq("penalty on a free reservation: 3 × floor 2.00 = 6.00", refunds.reservationPenaltyCents({ prepaidCents: 0, rates: RES }), 600);
  eq("penalty is capped: 3 × min(6 % of 400.00, 15.00) = 45.00", refunds.reservationPenaltyCents({ prepaidCents: 40000, rates: RES }), 4500);
  eq("penalty row: organizer −18.00, Pleis +18.00, nothing captured", pick(refunds.reservationPenaltyRow({ prepaidCents: 10000, rates: RES })), { commission: 1800, processing: 0, serviceFee: 0, gateway: 0, captured: 0, organizerNet: -1800, pleisNet: 1800 });
  let partialPrepaid = null;
  try {
    refunds.computeRefund({ original: prepaid, mode: "amount", amountCents: 5000, reasonCode: "goodwill" });
  } catch (e) {
    partialPrepaid = e.code;
  }
  eq("prepayment: whole amount only", partialPrepaid, "whole_amount_only");

  const ticket = original("TICKETING", fee.ticketingPurchase({ ticketPriceCents: 2000, serviceFeeCents: 163, rates: TIX }));
  const eventCancel = refunds.computeRefund({ original: ticket, mode: "full", reasonCode: "event_cancelled", processingRate: 0.015 });
  eq("event cancelled, ticket 20.00 + fee 1.63: guest 20.00, service fee kept", [eventCancel.guestGetsCents, eventCancel.C], [2000, 2000]);
  eq("event cancelled over the pair: organizer −0.30, Pleis +1.51, Monri 0.42", pair(ticket, eventCancel.row), { organizer: -30, pleis: 151, monri: 42 });

  console.log(`\n${failures ? `FAILED ${failures} of ${checks}` : `ALL PASS (${checks} checks)`}`);
  process.exit(failures ? 1 : 0);
})();
