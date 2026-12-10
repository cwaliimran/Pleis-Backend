const { sendResponse, getReadableErrorMessage, validateParams, convertTimezoneToUtc, parsePaginationParams, fireAndForget } = require("@utils/responseUtil");
const { createTicketingBookingService,
  getTicketingBookingsService,
  getTicketingBookingByIdService,
  updateTicketingBookingService,
  transferTicketingBookingService,
  updateTicketingBookingProtectionDetailsService,
  deleteTicketingBookingService, } = require("./ticketingBookingService");

const { NotificationTypes } = require("@NotificationsModel");
const { validateTicketingPayload } = require("./validators/ticketingValidation");
const { assertCheckoutConsent, logCheckoutConsent, ticketIdsOf } = require("../../../commonModules/legal/checkoutConsent");
const { assertModule } = require("../../../commonModules/subscriptions/company/moduleAccess");
const TicketingsModel = require("@TicketingsModel");
const { checkoutWithTicketsAndReservation } = require("./services/checkoutOrchestratorService");
const { validateReservationPayload } = require("../../reservations/validators/reservationValidation");
const { default: mongoose } = require("mongoose");
const {
  maybeSendFreeTicketingConfirmation,
  maybeSendFreeReservationConfirmation,
} = require("../../../helperUtils/plainConfirmationEmailService");

const createTicketingBooking = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const { timezone } = req.user;
    const { ticketings, paymentDetails, reservation, userBillingInformation = null, promoCode } = req.body;

    if (!validateTicketingPayload(req, res)) return;

    // #104 checkout legal block: Sales Terms, 16+ and one withdrawal waiver per ticket.
    const ticketIds = ticketIdsOf(ticketings);
    let consent;
    try {
      // #18 module gating: ticketing is always on; the reservation part of a combined
      // checkout needs Reservations in the Company's plan.
      if (reservation) {
        const companies = await TicketingsModel.find({ _id: { $in: ticketIds.filter((id) => mongoose.isValidObjectId(id)) } }).distinct("companyOrganizer");
        await assertModule(companies, "reservations");
      }
      consent = await assertCheckoutConsent({ confirmations: req.body.confirmations, ticketIds });
    } catch (error) {
      await session.abortTransaction();
      return sendResponse({ res, statusCode: error.statusCode || 400, translationKey: error.message, data: error.data || null });
    }

    let result;

    if (reservation) {
      // Combined flow
      const normalizedReservation =
        validateReservationPayload(req, res, reservation);
      if (!normalizedReservation) return;

      result = await checkoutWithTicketsAndReservation(
        {
          user: req.user,
          timezone,
          ticketings,
          reservation: normalizedReservation,
          paymentDetails,
          userBillingInformation,
          promoCode,
        },
        session
      );

      if (!result.success) {
        throw new Error(result.error);
      }
    } else {
      // Ticketing-only flow
      result = await createTicketingBookingService(
        {
          user: req.user._id,
          ticketings,
          paymentDetails,
          userBillingInformation,
          promoCode,
        },
        timezone,
        session
      );
    }

    await logCheckoutConsent({
      user: req.user,
      req,
      consent,
      ticketIds,
      context: {
        module: reservation ? "ticketing_reservation" : "ticketing",
        orderId: String(result?.orderId || result?.order?._id || ""),
        ...(result?.reservationId || result?.reservation?._id
          ? { reservationId: String(result.reservationId || result.reservation._id) }
          : {}),
      },
      session,
    });

    await session.commitTransaction();

    // Plain confirmation for free/€0 tickets (and free reservation in combined checkout).
    // Paid flows keep fiscal + payment-confirmation emails instead.
    const orderId = result?.orderId || result?.order?._id;
    if (orderId) {
      fireAndForget(
        maybeSendFreeTicketingConfirmation(orderId),
        "PLAIN_FREE_TICKET_CONFIRMATION",
      );
    }
    const reservationId = result?.reservationId || result?.reservation?._id;
    if (reservationId) {
      fireAndForget(
        maybeSendFreeReservationConfirmation(reservationId),
        "PLAIN_FREE_RESERVATION_CONFIRMATION",
      );
    }

    return sendResponse({
      res,
      statusCode: 201,
      translationKey: "booking_created_successfully",
      data: result,
    });

  } catch (err) {
    await session.abortTransaction();

    return sendResponse({
      res,
      statusCode: 400,
      translationKey: err.message,
      error: err,
    });
  } finally {
    session.endSession();
  }
};




const getTicketingBookings = async (req, res) => {
  try {
    const { page, limit } = parsePaginationParams(req);
    const { keyword, status, date, orderSort } = req.query;
    let { timezone, _id: userId } = req.user;
    const ticketingBookings = await getTicketingBookingsService({ page, limit, keyword, status, date, orderSort, timezone, userId });
    return sendResponse({ res, statusCode: 200, translationKey: "ticketing_bookings_fetched_successfully", data: ticketingBookings });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({ res, statusCode: readableError.statusCode, translationKey: readableError.message, error });
  }
};

const getTicketingBookingById = async (req, res) => {
  try {
    let { timezone } = req.user;
    const ticketingBooking = await getTicketingBookingByIdService(req.params.id, timezone);
    if (!ticketingBooking) return sendResponse({ res, statusCode: 404, translationKey: "ticketing_booking_not_found" });
    return sendResponse({ res, statusCode: 200, translationKey: "ticketing_booking_fetched_successfully", data: ticketingBooking });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({ res, statusCode: readableError.statusCode, translationKey: readableError.message, error });
  }
};

const updateTicketingBooking = async (req, res) => {
  try {
    const { timezone } = req.user;
    const ticketingBooking = await updateTicketingBookingService(req.params.id, req.body, timezone);
    return sendResponse({ res, statusCode: 200, translationKey: "ticketing_booking_updated_successfully", data: ticketingBooking });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({ res, statusCode: readableError.statusCode, translationKey: readableError.message, error });
  }
};

const deleteTicketingBooking = async (req, res) => {
  try {
    const ticketingBooking = await deleteTicketingBookingService(req.params.id);
    return sendResponse({ res, statusCode: 200, translationKey: "ticketing_booking_deleted_successfully", data: ticketingBooking });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({ res, statusCode: readableError.statusCode, translationKey: readableError.message, error });
  }
};

const transferTicketingBooking = async (req, res) => {
  try {
    const { timezone, _id: userId } = req.user;
    const { ticketingBookingId, newUserId } = req.body;

    // ==============================
    // STEP 1: PREPARE VALIDATION DATA
    // ==============================
    const validateData = {
      objectIdFields: ["ticketingBookingId", "newUserId"],
    };

    // ==============================
    // STEP 2: VALIDATE ALL FIELDS
    // ==============================
    if (!validateParams(req, res, validateData)) return;

    // ==============================
    // STEP 3: TRANSFER TICKETING BOOKING
    // ==============================
    const { success, message } = await transferTicketingBookingService(ticketingBookingId, newUserId, timezone, userId);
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

const updateTicketingBookingProtectionDetails = async (req, res) => {
  try {
    const { timezone } = req.user;
    const { protectionUserDetails } = req.body;
    const { id } = req.params

    // ==============================
    // STEP 1: PREPARE VALIDATION DATA
    // ==============================
    const validateData = {
      objectIdFields: ["id"],
    };
    if (!validateParams(req, res, validateData)) return;
    const ticketingBooking = await updateTicketingBookingProtectionDetailsService(id, protectionUserDetails, timezone);
    return sendResponse({ res, statusCode: 200, translationKey: "ticketing_booking_protection_details_updated_successfully" });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({ res, statusCode: readableError.statusCode, translationKey: readableError.message, error });
  }
};

module.exports = { createTicketingBooking, transferTicketingBooking, getTicketingBookings, getTicketingBookingById, updateTicketingBooking, deleteTicketingBooking, updateTicketingBookingProtectionDetails };

/** POST /quote: the price of a ticket selection, service fee included, before booking. */
const quoteTicketingBookingController = async (req, res) => {
  try {
    const { quoteTicketingBooking } = require("./ticketingBookingService");
    const { ticketings } = req.body || {};
    if (!Array.isArray(ticketings) || !ticketings.length) {
      return sendResponse({ res, statusCode: 400, translationKey: "ticketings_required" });
    }
    const data = await quoteTicketingBooking(ticketings, req.user?.timezone);
    return sendResponse({ res, statusCode: 200, translationKey: "success", data });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({ res, statusCode: readableError.statusCode || 400, translationKey: readableError.message, error });
  }
};
module.exports.quoteTicketingBookingController = quoteTicketingBookingController;
