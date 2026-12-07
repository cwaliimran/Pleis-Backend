/**
 * GET  …/events/:id/cancel-preview   what cancelling the event refunds and costs
 * POST …/events/:id/cancel           cancel the event and queue the refunds
 * Mounted in admin/events/eventRoutes.js (admin and organizer).
 */
const { sendResponse } = require("@utils/responseUtil");
const { resolveTransactionScope } = require("../ledger/transactionList/transactionScope");
const { eventCancelPreview, cancelEvent } = require("./eventCancel");

async function actorOf(req) {
  const scope = await resolveTransactionScope(req);
  const u = req.user || {};
  return {
    userId: u.originalUserId || u._id || null,
    role: scope.isSuperAdmin ? "superadmin" : scope.isManager ? "manager" : "organizer",
    name: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.username || "",
    via: "web_admin_app",
    organizations: (scope.organizations || []).map(String),
  };
}

function fail(res, error) {
  const statusCode = error?.statusCode || 500;
  if (statusCode >= 500) console.error("[event-cancel-api]", error);
  return sendResponse({
    res,
    statusCode,
    translationKey: error?.code || error?.message || "something_went_wrong",
    data: { code: error?.code || null, details: error?.details || {} },
  });
}

async function preview(req, res) {
  try {
    const data = await eventCancelPreview({ eventId: req.params.id, actor: await actorOf(req) });
    return sendResponse({ res, statusCode: 200, translationKey: "success", data });
  } catch (error) {
    return fail(res, error);
  }
}

async function cancel(req, res) {
  try {
    const data = await cancelEvent({ eventId: req.params.id, actor: await actorOf(req), reason: req.body?.reason });
    return sendResponse({ res, statusCode: 202, translationKey: "event_cancelled", data });
  } catch (error) {
    return fail(res, error);
  }
}

module.exports = { preview, cancel };
