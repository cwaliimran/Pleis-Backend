/**
 * Subscription spec v3.5 price fixtures (§6.1, §9, §4). Pure, no database:
 *   node backend/scripts/verifySubscriptionPricing.js
 */
const P = require("../commonModules/subscriptions/company/subscriptionPricing");
const { PROTOTYPE } = require("../commonModules/subscriptions/company/platformDefaults");

const D = PROTOTYPE;
let failed = 0;
const check = (label, actual, expected) => {
  const pass = actual === expected;
  if (!pass) failed += 1;
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}: ${actual}${pass ? "" : ` (expected ${expected})`}`);
};

const OR = { modules: ["ordering", "reservations"], orgs: 1, contract: "monthly" };
check("§6.1 calculated price, Ordering + Reservations, 1 org", P.computePrice(OR, D).monthly, 18);
const pct = P.pctFromFinalAmount(OR, D, 12);
check("§6.1 final amount 12.00 → lowered %", pct, 33.33);
check("§6.1 monthly after lowering", P.monthlyPrice(OR, D, { pct }), 12);
check("§6.1 Loyalty added", P.monthlyPrice({ ...OR, modules: [...OR.modules, "loyalty"] }, D, { pct }), 17);
check("§6.1 Reservations removed", P.monthlyPrice({ ...OR, modules: ["ordering"] }, D, { pct }), 3.33);

const A = { modules: ["ordering", "reservations"], orgs: 2, contract: "annual" };
check("§9 annual, 2 orgs, before", P.monthlyPrice(A, D), 30.78);
check("§9 annual, 2 orgs, Loyalty added", P.monthlyPrice({ ...A, modules: [...A.modules, "loyalty"] }, D), 43.61);
const q = P.changeQuote({
  current: A,
  next: { ...A, modules: [...A.modules, "loyalty"] },
  defaults: D,
  today: new Date("2026-10-22T10:00:00Z"),
  nextDueAt: new Date("2027-06-15T00:00:00Z"),
  billingSetupPaidAt: new Date("2026-06-15"),
  started: true,
});
check("§9 months left, rounded up", q.monthsLeft, 8);
check("§9 due now", q.dueNow, 102.64);

check("§4 billing setup fee, first payment module", P.setupFeeDue({ modules: ["ordering"] }, D, null), 39);
check("§4 billing setup fee, already paid", P.setupFeeDue({ modules: ["ordering", "ticketing"] }, D, new Date()), 0);
check("§4 billing setup fee, Base only", P.setupFeeDue({ modules: [] }, D, null), 0);
check("§4 billing setup fee waived (px.billing = 0)", P.setupFeeDue({ modules: ["ticketing"], px: { billing: 0 } }, D, null), 0);
check("§1 Ticketing has no monthly fee", P.computePrice({ modules: ["ticketing"], orgs: 3, contract: "monthly" }, D).monthly, 0);
check("§9 monthly contract: a change charges nothing now", P.changeQuote({ current: OR, next: { ...OR, orgs: 3 }, defaults: D, today: new Date(), nextDueAt: new Date(Date.now() + 9e8), started: true }).dueNow, 0);
check("§9 term downgrade: nothing now", P.changeQuote({ current: A, next: { ...A, modules: ["ordering"] }, defaults: D, today: new Date("2026-10-22"), nextDueAt: new Date("2027-06-15"), started: true }).dueNow, 0);
check("§6 multi-org 6+ ladder", P.computePrice({ modules: ["ordering"], orgs: 8, contract: "monthly" }, D).monthly, 30);

console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
