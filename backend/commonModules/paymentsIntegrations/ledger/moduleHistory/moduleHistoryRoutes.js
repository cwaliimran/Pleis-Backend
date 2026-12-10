/**
 * Module pages (Requirement Set v13.13 #2).
 *
 * GET /admin/module-history/:module          one page of rows + meta
 * GET /admin/module-history/:module/facets   filter-panel options of the scope
 * GET /admin/module-history/:module/export   CSV of the filtered rows
 * Same paths under /organizer/… with the organizer visibility (#8).
 *
 * :module = ordering | reservations | ticketing | subscriptions | loyalty
 * Query: page, limit, dateBasis, from, to (ISO), search, latestStateOnly,
 *        filters (JSON of the page's filter-panel values).
 *
 * The filters run in Mongo and Mongo cuts the page (common.pageOfRecords);
 * meta.exact is false when a row-level filter leaves the total open.
 */
const express = require("express");
const { sendResponse, getReadableErrorMessage } = require("@utils/responseUtil");
const createRateLimiter = require("../../../../helperUtils/rateLimiter");
const auth = require("../../../../middlewares/authMiddleware");
const { resolveTransactionScope } = require("../transactionList/transactionScope");

const MODULES = {
  ordering: () => require("./orderingHistory"),
  reservations: () => require("./reservationHistory"),
  ticketing: () => require("./ticketingHistory"),
  subscriptions: () => require("./subscriptionHistory"),
  loyalty: () => require("./loyaltyHistory"),
};

const router = express.Router();
const rl = createRateLimiter("ModuleHistory");
router.use(auth);

const fail = (res, error) => {
  const err = getReadableErrorMessage(error);
  return sendResponse({
    res,
    statusCode: error?.statusCode || err.statusCode || 500,
    translationKey: error?.statusCode === 403 ? "forbidden" : err.message,
  });
};

const moduleOf = (req) => {
  const load = MODULES[req.params.module];
  if (!load) {
    const err = new Error("not_found");
    err.statusCode = 404;
    throw err;
  }
  return load();
};

router.get("/:module", rl, async (req, res) => {
  try {
    const service = moduleOf(req);
    const scope = await resolveTransactionScope(req);
    const { rows, facets, meta, stats } = await service.list(scope, req.query);
    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "transactions_fetched_successfully",
      data: { rows, facets, stats, visibility: scope.isSuperAdmin ? "superadmin" : "organizer" },
      meta,
    });
  } catch (error) {
    return fail(res, error);
  }
});

router.get("/:module/facets", rl, async (req, res) => {
  try {
    const service = moduleOf(req);
    const scope = await resolveTransactionScope(req);
    const facets = service.facets ? await service.facets(scope) : (await service.list(scope, {})).facets;
    return sendResponse({ res, statusCode: 200, translationKey: "transactions_fetched_successfully", data: { facets } });
  } catch (error) {
    return fail(res, error);
  }
});

router.get("/:module/export", rl, async (req, res) => {
  try {
    const service = moduleOf(req);
    const scope = await resolveTransactionScope(req);
    const csv = await service.exportCsv(scope, req.query);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=pleis-${req.params.module}-${new Date().toISOString().slice(0, 10)}.csv`,
    );
    return res.send(csv);
  } catch (error) {
    return fail(res, error);
  }
});

module.exports = router;
