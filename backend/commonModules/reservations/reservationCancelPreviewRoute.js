/**
 * GET …/reservations/:id/cancel-preview (plan 02-refunds §2.4): what cancelling
 * a confirmed reservation costs, for the confirm dialogs of the admin panel and
 * the staff app. Same scope rules as the status change.
 */
const mongoose = require("mongoose");
const { sendResponse } = require("@utils/responseUtil");
const { UserReservations } = require("@UserReservationsModel");
const { reservationCancelPreview } = require("../paymentsIntegrations/refunds/reservationCancel");

async function cancelPreviewHandler(req, res) {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return sendResponse({ res, statusCode: 400, translationKey: "invalid_id" });
    }
    const reservation = await UserReservations.findById(id).lean();
    let inScope = Boolean(reservation) && reservation.status !== "deleted";
    const isStaff = req.user.userType === "staff";
    if (inScope && isStaff) {
      const { getOrganizationsAsStaff } = require("../../staff/organizations/organizationService");
      const orgs = (await getOrganizationsAsStaff(req.user._id)) || [];
      inScope = orgs.map((o) => String(o._id)).includes(String(reservation.organizationId));
    } else if (inScope && req.user.userType === "organizer") {
      inScope = String(reservation.companyOrganizer) === String(req.user._id);
    }
    if (!inScope) return sendResponse({ res, statusCode: 404, translationKey: "Reservation_not_found" });

    let preview;
    try {
      preview = await reservationCancelPreview({
        reservation,
        actorId: req.user.originalUserId || req.user._id,
        via: isStaff ? "staff" : "admin",
      });
    } catch (err) {
      preview = { applies: true, paid: true, refused: { code: err.code || err.message, details: err.details || {} } };
    }
    return sendResponse({ res, statusCode: 200, translationKey: "success", data: preview });
  } catch (error) {
    console.error("[reservation-cancel-preview]", error);
    return sendResponse({ res, statusCode: 500, translationKey: "something_went_wrong" });
  }
}

module.exports = { cancelPreviewHandler };
