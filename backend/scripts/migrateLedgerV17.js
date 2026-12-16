#!/usr/bin/env node
/**
 * Ledger v17 backfill (plan 01 §1.1; Logging Schema v17 `transactions`).
 *
 * For every PaymentLedgerEntry without the v17 fields it writes:
 *   entryKey, transactionType, status, stored split (grossCents, capturedCents,
 *   voucherAppliedCents, serviceFeeCents, commissionCents, processingFeeCents,
 *   gatewayCostCents, organizerNetCents, pleisNetCents, rates{…}),
 *   payoutEligibleAt, freeCancelUntil, documentStatus, refundedBaseCents.
 *
 * Rows already in a statement (statementId set) or PAID keep the money split the
 * statement actually used: it is read from the statement's own line breakdown
 * (rates.source = backfill_statement); nothing already paid is restated.
 * Other rows get today's platform rates (rates.source = backfill).
 *
 * Never changes payoutStatus, statementId or fiscalization fields, except:
 *   - a fully voucher-funded order not yet in a statement → EXCLUDED VOUCHER_FUNDED
 *   - with --v17-rows (and LEDGER_V17_ROWS=true): reservation prepayments and
 *     off-app orders not in any batch move from EXCLUDED to PENDING.
 *
 * Usage (from the repo root):
 *   NODE_ENV=dev node backend/scripts/migrateLedgerV17.js            dry run, report only
 *   NODE_ENV=dev node backend/scripts/migrateLedgerV17.js --apply    write the fields
 *   … --apply --indexes   then create the unique entryKey index and drop the
 *                         old unique { orderId, module } (needs every row keyed)
 *   … --force             recompute rows that already have v17 fields
 */
const path = require("path");
const NODE_ENV = process.env.NODE_ENV || "dev";
require("dotenv").config({ path: path.join(__dirname, "..", "..", `.env.${NODE_ENV}`), override: true });

const moduleAlias = require("module-alias");
const aliases = require("../../aliasConfig/pathAliases.config");
for (const [alias, target] of Object.entries(aliases)) {
  moduleAlias.addAlias(alias, path.join(__dirname, "..", "..", target));
}

const mongoose = require("mongoose");
const LEDGER = "../commonModules/paymentsIntegrations/ledger";
const PaymentLedgerEntry = require(`${LEDGER}/PaymentLedgerEntry.model`);
const PayoutBatch = require(`${LEDGER}/PayoutBatch.model`);
const { computePurchaseFields, loadCaptureContext, purchaseEntryKey, PURCHASE_TYPE } = require(`${LEDGER}/ledgerV17`);
const { loadPlatformSettings, loadGatewayRate } = require(`${LEDGER}/rateResolver`);
const { splitLedgerEntry, defaultCommissionRates, ratesFromSubscriptionCommissions } = require(`${LEDGER}/commissionSplit`);

const APPLY = process.argv.includes("--apply");
const INDEXES = process.argv.includes("--indexes");
const FORCE = process.argv.includes("--force");
const V17_ROWS = process.argv.includes("--v17-rows");

// Models the context loader reads through mongoose.model(name).
require("../commonModules/events/Event");
require("../admin/reservation/reservationPreferences/ReservationPreferences");

const euro = (c) => (Math.round(Number(c) || 0) / 100).toFixed(2);

async function statementBreakdownIndex() {
  const map = new Map();
  const batches = await PayoutBatch.find({}).lean();
  for (const b of batches) {
    const lines = [...(b.organizerLines || []), ...(b.lineBreakdown || [])];
    for (const line of lines) {
      for (const br of line?.breakdown || (line?.entryId ? [line] : [])) {
        if (br?.entryId) map.set(String(br.entryId), { ...br, batchId: String(b._id) });
      }
    }
  }
  return map;
}

async function refundedOf(module, orderId) {
  const db = mongoose.connection.db;
  if (module === "ORDERING") {
    const o = await db.collection("menuorders").findOne({ _id: orderId }, { projection: { paymentStatus: 1 } });
    return o?.paymentStatus === "refunded";
  }
  const coll = module === "TICKETING" ? "ticketingorders" : module === "RESERVATION" ? "userreservations" : null;
  if (!coll) return false;
  const o = await db.collection(coll).findOne({ _id: orderId }, { projection: { "paymentDetails.paymentStatus": 1 } });
  return o?.paymentDetails?.paymentStatus === "refunded";
}

async function documentStatusOf(entry) {
  if (entry.paymentChannel === "offapp") return "NONE";
  const db = mongoose.connection.db;
  const [conf, inv] = await Promise.all([
    db.collection("paymentconfirmations").countDocuments({ orderId: entry.orderId }),
    db.collection("billkoinvoices").countDocuments({ orderId: entry.orderId }),
  ]);
  return conf + inv > 0 ? "GENERATED" : "PENDING";
}

(async () => {
  await mongoose.connect(process.env.BASE_URL);
  console.log(`Ledger v17 backfill — ${APPLY ? "APPLY" : "DRY RUN"} (${NODE_ENV})${FORCE ? " --force" : ""}${V17_ROWS ? " --v17-rows" : ""}`);
  if (V17_ROWS && String(process.env.LEDGER_V17_ROWS).toLowerCase() !== "true") {
    console.error("--v17-rows needs LEDGER_V17_ROWS=true in the environment (the writer must agree). Stopping.");
    process.exit(2);
  }

  const platform = await loadPlatformSettings();
  const gateway = await loadGatewayRate(new Date());
  const legacyRates = platform
    ? ratesFromSubscriptionCommissions(platform, defaultCommissionRates())
    : defaultCommissionRates();
  const breakdowns = await statementBreakdownIndex();

  const filter = FORCE ? {} : { $or: [{ entryKey: { $exists: false } }, { organizerNetCents: null }] };
  const rows = await PaymentLedgerEntry.find(filter).lean();
  const total = await PaymentLedgerEntry.countDocuments();

  const perModule = {};
  const diffs = [];
  const problems = [];
  const statusMoves = [];
  let written = 0;

  for (const e of rows) {
    const m = e.module;
    perModule[m] = perModule[m] || { rows: 0, fromStatement: 0, recomputed: 0 };
    perModule[m].rows += 1;

    const inStatement = Boolean(e.statementId) || e.payoutStatus === "PAID";
    const legacy = splitLedgerEntry(e, legacyRates);
    let fields;
    try {
      const ctx = await loadCaptureContext(m, e.orderId);
      // A reservation prepayment keeps the rule it was written under: commission on the
      // row (16.12.2026) only when it already had it, else its commission row at check-in.
      fields = await computePurchaseFields(e, {
        ctx,
        platform,
        gateway,
        rateSource: "backfill",
        commissionOnPurchase: e.commissionOnPurchase === true,
      });
    } catch (err) {
      problems.push({ id: String(e._id), module: m, error: err.message });
      continue;
    }
    if (!fields) {
      problems.push({ id: String(e._id), module: m, error: "unsupported module" });
      continue;
    }
    const { voucherFunded, ...set } = fields;

    if (inStatement) {
      // Keep what the statement paid: its own line breakdown, else the legacy split.
      const br = breakdowns.get(String(e._id));
      const src = br || legacy;
      const received = Math.round(Number(e.amountCents) || 0);
      set.organizerNetCents = Math.round(Number(src.organizerNetCents) || 0);
      set.pleisNetCents = Math.round(Number(src.pleisNetCents) || 0);
      set.gatewayCostCents = Math.round(Number(src.gatewayCostCents) || 0);
      set.capturedCents = received;
      set.processingFeeCents = 0;
      set.commissionCents = Math.max(0, received - set.organizerNetCents - (set.serviceFeeCents || 0));
      set.rates = { ...set.rates, processing: 0, source: br ? "backfill_statement" : "backfill_statement_legacy" };
      perModule[m].fromStatement += 1;
    } else {
      perModule[m].recomputed += 1;
      if (
        m !== "RESERVATION" &&
        m !== "SUBSCRIPTION" &&
        (legacy.organizerNetCents !== set.organizerNetCents || legacy.pleisNetCents !== set.pleisNetCents)
      ) {
        diffs.push({
          id: String(e._id),
          module: m,
          gross: euro(set.grossCents),
          captured: euro(set.capturedCents),
          legacyOrganizer: euro(legacy.organizerNetCents),
          v17Organizer: euro(set.organizerNetCents),
          legacyPleis: euro(legacy.pleisNetCents),
          v17Pleis: euro(set.pleisNetCents),
          processing: euro(set.processingFeeCents),
        });
      }
    }

    // Invariant on what will be stored.
    const base = set.capturedCents;
    if (set.organizerNetCents + set.pleisNetCents + set.gatewayCostCents !== base) {
      problems.push({ id: String(e._id), module: m, error: `invariant ${set.organizerNetCents}+${set.pleisNetCents}+${set.gatewayCostCents} != ${base}` });
    }

    set.entryKey = e.entryKey || purchaseEntryKey(m, e.orderId);
    set.transactionType = e.transactionType || PURCHASE_TYPE[m];
    const refunded = await refundedOf(m, e.orderId);
    set.status = refunded ? "refunded" : "completed";
    set.refundedBaseCents = refunded ? Math.max(0, set.capturedCents) : e.refundedBaseCents || 0;
    set.documentStatus = await documentStatusOf(e);
    if (e.payoutEligibleAt && !FORCE) set.payoutEligibleAt = e.payoutEligibleAt;

    const extra = {};
    if (!inStatement && voucherFunded && e.payoutStatus === "PENDING") {
      Object.assign(extra, { payoutStatus: "EXCLUDED", exclusionReason: "VOUCHER_FUNDED", excludedAt: new Date(), excludedBy: null });
      statusMoves.push({ id: String(e._id), module: m, from: e.payoutStatus, to: "EXCLUDED VOUCHER_FUNDED" });
    }
    if (V17_ROWS && !inStatement && e.payoutStatus === "EXCLUDED") {
      const isRes = m === "RESERVATION" && e.exclusionReason === "RESERVATION_ACT_NOT_COMMISSIONED";
      const isOffApp = e.paymentChannel === "offapp" && e.exclusionReason === "OFF_APP_PAYMENT" && !e.offAppBatchId;
      if (isRes || isOffApp) {
        Object.assign(extra, { payoutStatus: "PENDING", exclusionReason: null, excludedAt: null, excludedBy: null });
        statusMoves.push({ id: String(e._id), module: m, from: `EXCLUDED ${e.exclusionReason}`, to: "PENDING" });
      }
    }

    if (APPLY) {
      await PaymentLedgerEntry.updateOne({ _id: e._id }, { $set: { ...set, ...extra } });
      written += 1;
    }
  }

  console.log(`\nRows in ledger: ${total}; needing v17 fields: ${rows.length}${APPLY ? `; written: ${written}` : ""}`);
  console.table(perModule);
  console.log(`\nRows whose v17 split differs from today's read-time split (processing fee added, tip commission retired): ${diffs.length}`);
  if (diffs.length) console.table(diffs.slice(0, 50));
  if (statusMoves.length) {
    console.log(`\nPayout status changes: ${statusMoves.length}`);
    console.table(statusMoves);
  }
  if (problems.length) {
    console.log(`\nProblems: ${problems.length}`);
    console.table(problems);
  }

  if (INDEXES) {
    if (!APPLY) {
      console.log("\n--indexes needs --apply. Skipped.");
    } else {
      const coll = PaymentLedgerEntry.collection;
      const unkeyed = await PaymentLedgerEntry.countDocuments({ entryKey: { $exists: false } });
      const dupes = await PaymentLedgerEntry.aggregate([
        { $match: { entryKey: { $type: "string" } } },
        { $group: { _id: "$entryKey", n: { $sum: 1 } } },
        { $match: { n: { $gt: 1 } } },
      ]);
      if (unkeyed || dupes.length) {
        console.log(`\nIndexes NOT changed: ${unkeyed} rows without entryKey, ${dupes.length} duplicate keys.`);
      } else {
        await coll.createIndex(
          { entryKey: 1 },
          { unique: true, partialFilterExpression: { entryKey: { $type: "string" } }, name: "entryKey_1" },
        );
        const names = (await coll.indexes()).map((i) => i.name);
        if (names.includes("orderId_1_module_1")) {
          await coll.dropIndex("orderId_1_module_1");
          console.log("\nCreated unique entryKey_1; dropped unique orderId_1_module_1.");
        } else {
          console.log("\nCreated unique entryKey_1; orderId_1_module_1 was already gone.");
        }
      }
    }
  }

  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
