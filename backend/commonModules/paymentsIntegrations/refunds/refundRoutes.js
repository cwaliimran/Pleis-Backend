/**
 * Refund API (Monri v1.9 §6.3; plan 02-refunds §2.4). Mounted at
 * /admin/refunds and /organizer/refunds.
 *
 *   GET  /reasons             the reasons the dialog offers this actor (?module= for one module)
 *   GET  /context?originalEntryId=   can this row be refunded, why not, what is left, lines, reasons
 *   POST /preview             the amounts the dialog shows (and a refusal, if any)
 *   POST /                    start a refund; body.idempotencyKey or the Idempotency-Key header
 *   GET  /?originalEntryId=   the refund attempts of one purchase
 *   GET  /:id                 one refund attempt
 *
 * Body: { originalEntryId | module + orderId, mode: full|amount|items, amountCents,
 *         items, reasonCode, note }
 * Errors carry data.code (a stable refusal code) and data.details.
 */
const express = require("express");
const mongoose = require("mongoose");
const { sendResponse } = require("@utils/responseUtil");
const createRateLimiter = require("../../../helperUtils/rateLimiter");
const auth = require("../../../middlewares/authMiddleware");
const { resolveTransactionScope } = require("../ledger/transactionList/transactionScope");
const PaymentLedgerEntry = require("../ledger/PaymentLedgerEntry.model");
const RefundAttempt = require("./RefundAttempt.model");
const { previewRefund, startRefund } = require("./refundEngine");
const { dialogReasons } = require("./reasonCodes");
const { refundContext } = require("./refundContext");

const router = express.Router();
const rl = createRateLimiter("Refunds");
router.use(auth);

const MODULE_OF = {
  ordering: "ORDERING",
  reservation: "RESERVATION",
  reservations: "RESERVATION",
  ticketing: "TICKETING",
  subscription: "SUBSCRIPTION",
  subscriptions: "SUBSCRIPTION",
};

function fail(res, error) {
  const statusCode = error?.statusCode || 500;
  if (statusCode >= 500) console.error("[refund-api]", error);
  return sendResponse({
    res,
    statusCode,
    translationKey: error?.code || error?.message || "something_went_wrong",
    data: { code: error?.code || null, details: error?.details || {} },
  });
}

async function actorOf(req) {
  const scope = await resolveTransactionScope(req);
  const u = req.user || {};
  return {
    scope,
    actor: {
      userId: u.originalUserId || u._id || null,
      role: scope.isSuperAdmin ? "superadmin" : scope.isManager ? "manager" : "organizer",
      name: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.username || "",
      via: "web_admin_app",
      organizations: (scope.organizations || []).map(String),
    },
  };
}

function inputOf(body = {}) {
  const amount = body.amountCents == null || body.amountCents === "" ? undefined : Number(body.amountCents);
  return {
    originalEntryId: mongoose.isValidObjectId(body.originalEntryId) ? body.originalEntryId : undefined,
    module: MODULE_OF[String(body.module || "").toLowerCase()] || (String(body.module || "").toUpperCase() || undefined),
    orderId: mongoose.isValidObjectId(body.orderId) ? body.orderId : undefined,
    // full | amount | items ("partial" is read as amount, or items when items are sent).
    mode: ["amount", "items"].includes(body.mode)
      ? body.mode
      : body.mode === "partial"
        ? Array.isArray(body.items) && body.items.length ? "items" : "amount"
        : "full",
    amountCents: amount,
    items: Array.isArray(body.items) ? body.items.slice(0, 200) : [],
    reasonCode: String(body.reasonCode || ""),
    note: String(body.note || "").slice(0, 1000),
  };
}

function inScope(scope, organization) {
  if (scope.isSuperAdmin) return true;
  return (scope.organizations || []).map(String).includes(String(organization));
}

router.get("/reasons", rl, async (req, res) => {
  try {
    const { scope } = await actorOf(req);
    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "success",
      data: { reasons: dialogReasons({ isSuperAdmin: scope.isSuperAdmin, module: MODULE_OF[String(req.query.module || "").toLowerCase()] }) },
    });
  } catch (error) {
    return fail(res, error);
  }
});

router.get("/context", rl, async (req, res) => {
  try {
    const { scope, actor } = await actorOf(req);
    if (!mongoose.isValidObjectId(req.query.originalEntryId)) {
      return fail(res, Object.assign(new Error("original_entry_required"), { statusCode: 400, code: "original_entry_required" }));
    }
    const context = await refundContext({ originalEntryId: req.query.originalEntryId, actor });
    if (!context || !inScope(scope, (await PaymentLedgerEntry.findById(req.query.originalEntryId).select("organization").lean())?.organization)) {
      return fail(res, Object.assign(new Error("not_found"), { statusCode: 404, code: "not_found" }));
    }
    return sendResponse({ res, statusCode: 200, translationKey: "success", data: context });
  } catch (error) {
    return fail(res, error);
  }
});

router.post("/preview", rl, async (req, res) => {
  try {
    const { actor } = await actorOf(req);
    const preview = await previewRefund({ ...inputOf(req.body), actor, source: "dialog" });
    return sendResponse({ res, statusCode: 200, translationKey: "success", data: preview });
  } catch (error) {
    return fail(res, error);
  }
});

router.post("/", rl, async (req, res) => {
  try {
    const { actor } = await actorOf(req);
    const idempotencyKey = String(req.body?.idempotencyKey || req.get("Idempotency-Key") || "").slice(0, 200);
    const attempt = await startRefund({ ...inputOf(req.body), actor, idempotencyKey, source: "dialog" });
    // not_sent: Monri never got it, nothing was refunded; the dialog lets the user try again.
    const statusCode =
      attempt.status === "approved" ? 201 : attempt.status === "declined" ? 409 : attempt.status === "not_sent" ? 502 : 202;
    const code = attempt.status === "declined" ? "refund_declined" : attempt.status === "not_sent" ? "refund_not_sent" : null;
    return sendResponse({
      res,
      statusCode,
      translationKey: `refund_${attempt.status}`,
      data: { attempt, code },
    });
  } catch (error) {
    return fail(res, error);
  }
});

/**
 * POST /chargeback  { originalEntryId, note, idempotencyKey }  superadmin only.
 * The guest's bank took the money back: a reverse row with channel chargeback,
 * no Monri call; before payout the original is EXCLUDED (CHARGEBACK).
 */
router.post("/chargeback", rl, async (req, res) => {
  try {
    const { actor, scope } = await actorOf(req);
    if (!scope.isSuperAdmin) {
      return fail(res, Object.assign(new Error("chargeback_superadmin_only"), { statusCode: 403, code: "chargeback_superadmin_only" }));
    }
    const note = String(req.body?.note || "").trim().slice(0, 1000);
    if (!note) return fail(res, Object.assign(new Error("note_required"), { statusCode: 400, code: "note_required" }));
    const idempotencyKey = String(req.body?.idempotencyKey || req.get("Idempotency-Key") || "").slice(0, 200);
    const attempt = await startRefund({
      originalEntryId: mongoose.isValidObjectId(req.body?.originalEntryId) ? req.body.originalEntryId : undefined,
      mode: "full",
      reasonCode: "chargeback",
      note,
      channel: "chargeback",
      actor,
      source: "chargeback",
      idempotencyKey,
    });
    return sendResponse({ res, statusCode: 201, translationKey: "chargeback_recorded", data: { attempt } });
  } catch (error) {
    return fail(res, error);
  }
});

/**
 * Refunds outside the app (offAppRefund.js): a row paid at the venue that the
 * organizer refunded there is marked refunded. Whole amount only; organizer,
 * manager or superadmin. No Monri call; the commission and the loyalty come back.
 *
 * POST /offapp/preview  { originalEntryId }
 * POST /offapp          { originalEntryId, note, idempotencyKey }
 */
router.post("/offapp/preview", rl, async (req, res) => {
  try {
    const { actor } = await actorOf(req);
    const { previewOffAppRefund } = require("./offAppRefund");
    const data = await previewOffAppRefund({ originalEntryId: req.body?.originalEntryId, actor });
    return sendResponse({ res, statusCode: 200, translationKey: "success", data });
  } catch (error) {
    return fail(res, error);
  }
});

router.post("/offapp", rl, async (req, res) => {
  try {
    const { actor } = await actorOf(req);
    const { markOffAppRefunded } = require("./offAppRefund");
    const idempotencyKey = String(req.body?.idempotencyKey || req.get("Idempotency-Key") || "").slice(0, 200);
    const attempt = await markOffAppRefunded({
      originalEntryId: req.body?.originalEntryId,
      note: String(req.body?.note || "").trim().slice(0, 1000),
      actor,
      idempotencyKey,
    });
    return sendResponse({ res, statusCode: 201, translationKey: "offapp_refund_recorded", data: { attempt } });
  } catch (error) {
    return fail(res, error);
  }
});

router.get("/", rl, async (req, res) => {
  try {
    const { scope } = await actorOf(req);
    if (!mongoose.isValidObjectId(req.query.originalEntryId)) {
      return fail(res, Object.assign(new Error("original_entry_required"), { statusCode: 400, code: "original_entry_required" }));
    }
    const original = await PaymentLedgerEntry.findById(req.query.originalEntryId).select("organization").lean();
    if (!original || !inScope(scope, original.organization)) {
      return fail(res, Object.assign(new Error("not_found"), { statusCode: 404, code: "not_found" }));
    }
    const attempts = await RefundAttempt.find({ originalEntryId: original._id }).sort({ createdAt: -1 }).lean();
    return sendResponse({ res, statusCode: 200, translationKey: "success", data: { attempts } });
  } catch (error) {
    return fail(res, error);
  }
});

router.get("/:id", rl, async (req, res) => {
  try {
    const { scope } = await actorOf(req);
    const attempt = mongoose.isValidObjectId(req.params.id) ? await RefundAttempt.findById(req.params.id).lean() : null;
    const original = attempt ? await PaymentLedgerEntry.findById(attempt.originalEntryId).select("organization").lean() : null;
    if (!attempt || !original || !inScope(scope, original.organization)) {
      return fail(res, Object.assign(new Error("not_found"), { statusCode: 404, code: "not_found" }));
    }
    return sendResponse({ res, statusCode: 200, translationKey: "success", data: { attempt } });
  } catch (error) {
    return fail(res, error);
  }
});

module.exports = router;
