const { default: mongoose } = require("mongoose");
const {
  sendResponse,
  parsePaginationParams,
  validateParams,
  getReadableErrorMessage,
  convertTimezoneToUtc,
  convertTimezoneToUtcDateOnly,
  convertToUtcDateOnly,
  fireAndForget,
} = require("../../helperUtils/responseUtil");
const reservationService = require("./reservationService");
const { validateReservationPayload } = require("./validators/reservationValidation");
const {
  maybeSendFreeReservationConfirmation,
} = require("../../helperUtils/plainConfirmationEmailService");
const { BYPASS_RESERVATION_PAYMENT } = require("../../config/CONSTANTS");
const {
  reservationOrderFinalizerService,
} = require("../../commonModules/paymentsIntegrations/dummyChargeForTesting/orderFinalizers/reservationOrderFinalizerService");
const { UserReservations } = require("@UserReservationsModel");
const { reservationsFormatter } = require("./formaters/reservationFormetter");
const { assertCheckoutConsent, logCheckoutConsent } = require("../../commonModules/legal/checkoutConsent");
const { assertModule, companyOfOrganization } = require("../../commonModules/subscriptions/company/moduleAccess");

const createReservation = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    if(req.user.userType === "organizer") {
      req.body.companyOrganizer = req.user._id;
    }
    session.startTransaction();

    const normalizedReservation = validateReservationPayload(req, res, req.body);
    if (!normalizedReservation) return;
    let userId = req?.user.userType === "user" ? req.user._id : null;

    // #18 module gating: no new reservations without Reservations in the Company's plan.
    if (req.user.userType !== "admin") {
      try {
        const companyId =
          (await companyOfOrganization(normalizedReservation.organizationId || req.body.organizationId)) ||
          normalizedReservation.companyOrganizer ||
          req.body.companyOrganizer;
        await assertModule(companyId, "reservations");
      } catch (error) {
        await session.abortTransaction();
        return sendResponse({ res, statusCode: error.statusCode || 403, translationKey: error.message, data: error.data || null });
      }
    }

    // #104 checkout legal block (Sales Terms + 16+). Checked up front when the app sends
    // it; a reservation that goes straight to payment cannot be created without it.
    const hasConfirmations = !!userId && req.body.confirmations != null;
    let consent = null;
    if (hasConfirmations) {
      try {
        consent = await assertCheckoutConsent({ confirmations: req.body.confirmations });
      } catch (error) {
        await session.abortTransaction();
        return sendResponse({ res, statusCode: error.statusCode || 400, translationKey: error.message, data: error.data || null });
      }
    }
    // if (normalizedReservation.firstName || normalizedReservation.lastName) {
    //   userId = null; // Set userId to null if the user is not logged in
    // }

    const result = await reservationService.createReservationService(
      {
        ...normalizedReservation,
        userId,
        user: req.user,
      },
      session,
    );

    if (!result.success) {
      await session.abortTransaction();

      return sendResponse({
        res,
        statusCode: 409,
        translationKey: result.error || result.message || "Reservation_creation_failed",
      });
    }

    if (userId && result.reservation?.status === "pendingPayment" && !consent) {
      // Paid checkout: the Sales Terms / 16+ ticks are mandatory (#104).
      await session.abortTransaction();
      return sendResponse({ res, statusCode: 400, translationKey: "sales_terms_acceptance_required" });
    }
    if (consent) {
      await logCheckoutConsent({
        user: req.user,
        req,
        consent,
        context: { module: "reservation", reservationId: String(result.reservation?._id || "") },
        session,
      });
    }

    await session.commitTransaction();

    const reservationId = result.reservation?._id;
    let responseData = result.reservation;

    if (
      BYPASS_RESERVATION_PAYMENT &&
      reservationId &&
      (result.reservation?.status === "pendingPayment" ||
        (result.reservation?.paymentDetails?.paymentStatus === "pending" &&
          Number(result.reservation?.amount || 0) > 0))
    ) {
      await reservationOrderFinalizerService({
        reservationId,
        result: {
          status: "paid",
          transactionId: `BYPASS_${Date.now()}`,
        },
      });

      const paidReservation = await UserReservations.findById(reservationId);
      if (paidReservation) {
        responseData = reservationsFormatter(
          paidReservation,
          req.user?.timezone || "UTC",
        );
      }
    }

    if (reservationId) {
      fireAndForget(
        maybeSendFreeReservationConfirmation(reservationId),
        "PLAIN_FREE_RESERVATION_CONFIRMATION",
      );
    }

    return sendResponse({
      res,
      statusCode: 201,
      translationKey: "Reservation_created_successfully",
      data: responseData,
    });
  } catch (error) {
    if (session.inTransaction()) {
      await session.abortTransaction();
    }
    const readableError = getReadableErrorMessage(error);

    return sendResponse({
      res,
      statusCode: readableError.statusCode || 500,
      translationKey: readableError.message,
      error,
    });
  } finally {
    session.endSession();
  }
};

const getReservations = async (req, res) => {
  const { page, limit } = parsePaginationParams(req);
  let { keyword, status = "confirmed", date, availability = "", eventId, organizationId } = req.query;
  const timezone = req.user.timezone;
  try {
    if (
      !date || // Check if date is missing
      ((eventId === undefined || eventId === null || eventId === "undefined" || eventId === "null") && // Check if eventId is missing or invalid
        (organizationId === undefined ||
          organizationId === null ||
          organizationId === "undefined" ||
          organizationId === "null")) // Check if organizationId is missing or invalid
    ) {
      return sendResponse({
        res,
        statusCode: 400,
        translationKey: "date_and_eventId_or_organizationId_is_required",
      });
    }

    const userId = req.user._id;
    (eventId, organizationId);

    if (eventId && eventId !== "undefined" && eventId !== "null") {
      eventId = eventId;
    } else if (organizationId && organizationId !== "undefined" && organizationId !== "null") {
      organizationId = organizationId;
    }

    const { reservations, meta } = await reservationService.getReservations({
      timezone,
      page,
      limit,
      keyword,
      status,
      userId,
      eventId,
      organizationId,
      date,
      availability,
    });

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "reservations_fetched_successfully",
      data: reservations,
      meta,
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: readableError.statusCode,
      translationKey: readableError.message,
      error,
    });
  }
};
const getUserReservationDetails = async (req, res) => {
  const { id } = req.params; // Capture the ID from params
  const timezone = req.user.timezone;

  if (
    !validateParams(req, res, {
      pathParams: ["id"],
      objectIdFields: ["id"],
    })
  )
    return;

  try {
    // Call the service directly with the ID
    const reservationDetails = await reservationService.getUserReservationDetailsService(id, timezone);

    if (!reservationDetails) {
      return sendResponse({
        res,
        statusCode: 404,
        translationKey: "Reservation_not_found",
      });
    }

    // Send the response with the reservation details
    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "Reservation_details_fetched_successfully",
      data: reservationDetails,
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: readableError.statusCode,
      translationKey: readableError.message,
      error,
    });
  }
};

const getUserReservations = async (req, res) => {
  const { page, limit } = parsePaginationParams(req);
  let { keyword, date } = req.query;
  try {
    const userId = req.user._id;
    const timezone = req.user.timezone;
    const { reservations, meta } = await reservationService.getUserReservations({
      timezone,
      page,
      limit,
      keyword,
      userId,
      date,
    });

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "reservations_fetched_successfully",
      data: reservations,
      meta,
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: readableError.statusCode,
      translationKey: readableError.message,
      error,
    });
  }
};

const transferReservation = async (req, res) => {
  try {
    const { timezone, _id: userId } = req.user;
    const { reservationId, newUserId } = req.body;

    // ==============================
    // STEP 1: PREPARE VALIDATION DATA
    // ==============================
    const validateData = {
      objectIdFields: ["reservationId", "newUserId"],
    };

    // ==============================
    // STEP 2: VALIDATE ALL FIELDS
    // ==============================
    if (!validateParams(req, res, validateData)) return;

    // ==============================
    // STEP 3: TRANSFER RESERVATION
    // ==============================
    const { success, message } = await reservationService.transferReservation(reservationId, newUserId, userId);

    if (!success) {
      return sendResponse({
        res,
        statusCode: 400,
        translationKey: message,
      });
    }

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: message,
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);

    return sendResponse({
      res,
      statusCode: readableError.statusCode,
      translationKey: readableError.message,
      error,
    });
  }
};

const acceptReservationChange = async (req, res) => {
  const { id } = req.params;
  const userId = req.user._id;

  // Validate params
  if (
    !validateParams(req, res, {
      pathParams: ["id"],
      objectIdFields: ["id"],
    })
  )
    return;

  try {
    const result = await reservationService.acceptReservationChange(id, userId);

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "Reservation_change_accepted",
      data: result,
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);

    return sendResponse({
      res,
      statusCode: readableError.statusCode || 500,
      translationKey: readableError.message,
      error,
    });
  }
};

const cancelReservation = async (req, res) => {
  const { id } = req.params;
  const userId = req.user._id;

  if (
    !validateParams(req, res, {
      pathParams: ["id"],
      objectIdFields: ["id"],
    })
  )
    return;

  try {
    const result = await reservationService.cancelReservation(id, userId);

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "Reservation_cancelled_successfully",
      data: result,
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);

    return sendResponse({
      res,
      statusCode: readableError.statusCode || 500,
      translationKey: readableError.message,
      error,
    });
  }
};

const getCancelPreview = async (req, res) => {
  if (!validateParams(req, res, { pathParams: ["id"], objectIdFields: ["id"] })) return;
  try {
    const data = await reservationService.getCancelPreview(req.params.id, req.user._id);
    return sendResponse({ res, statusCode: 200, translationKey: "success", data });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: error.statusCode || readableError.statusCode || 500,
      translationKey: readableError.message,
      error,
    });
  }
};

const getReservationSlots = async (req, res) => {
  const { date, organization } = req.query;
  const userId = req.user._id;
  const timezone = req.user.timezone;
  try {
    if (!date || !organization) {
      return sendResponse({
        res,
        statusCode: 400,
        translationKey: "date_and_organization_are_required",
      });
    }
    const { data, message } = await reservationService.getReservationSlotsService({
      userId,
      date,
      organizationId: organization,
      timezone,
    });
    return sendResponse({
      res,
      statusCode: 200,
      translationKey: message,
      data,
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);

    return sendResponse({
      res,
      statusCode: readableError.statusCode || 500,
      translationKey: readableError.message,
      error,
    });
  }
};

const getTodayReservationVoucher = async (req, res) => {
  const user = req?.user;
  if (
    !validateParams(req, res, {
      queryParams: ["organizationId"],
      objectIdFields: ["organizationId"],
    })
  )
    return;
  try {
    const result = await reservationService.getTodayReservationVoucherService({
      user,
      filter: req.query,
    });

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "Success",
      data: result,
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);

    return sendResponse({
      res,
      statusCode: readableError.statusCode || 500,
      translationKey: readableError.message,
      error,
    });
  }
};

module.exports = {
  createReservation,
  getReservations,
  getUserReservations,
  getUserReservationDetails,
  transferReservation,
  acceptReservationChange,
  cancelReservation,
  getCancelPreview,
  getReservationSlots,
  getTodayReservationVoucher,
};
