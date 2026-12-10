// services/reservationservice.js
const { reservationsFormatter, userReservationsFormatter, logQRCode } = require("./formaters/reservationFormetter");
const ReservationRepo = require("./reservationRepository");
const { formatOrganization } = require("../../commonModules/organizations/formatter/formatOrganization");
const { isOrganizationOpenNow } = require("../../shared/commonSchemas/operatingHours");
const { checkReservationCapacity } = require("../../admin/reservation/reservationType/reservationTypeRepository");
const {
  getReservationPreferencess,
} = require("../../admin/reservation/reservationPreferences/reservationPreferencesRepository");
const { evaluateCancellationEligibility, policyForReservation } = require("./cancellationPolicy");

const getOccupancyPercentage = (existingReservation, capacityCheck) => {
  if (typeof existingReservation !== "number" || typeof capacityCheck !== "number") {
    throw new Error("existingReservation and capacityCheck must be numbers");
  }

  if (capacityCheck <= 0) {
    return 0; // avoid division by zero / invalid capacity
  }

  if (existingReservation < 0) {
    throw new Error("existingReservation cannot be negative");
  }

  const percentage = (existingReservation / capacityCheck) * 100;

  return Math.min(percentage, 100); // cap at 100% in case of overbooking
};
const createReservationService = async (data, session) => {
  if (!session) throw new Error("session_required");
  const userTimezone = data?.user?.timezone || "UTC";
  const [check, organizationPreferences] = await Promise.all([
    ReservationRepo.checkReservationAvailability({
      reservationTypeId: data.reservationType,
      partySize: data.partySize,
      numberOfTables: data.numberOfTables,
      organization: data.organizationId,
      timingSlots: data.timingSlots,
      userId: data.userId,
    }),
    getReservationPreferencess({ organization: data.organizationId }),
  ]);
  if (!check.allowed) {
    return {
      success: false,
      message: check.message || "Reservation not allowed",
    };
  }
  const date = data.timingSlots?.dateTimeSlots?.[0]?.date || new Date().toISOString().slice(0, 10);

  const [existingReservation, capacityCheck] = await Promise.all([
    ReservationRepo.bookedCapacity({
      reservationTypeId: data.reservationType,
      date,
    }),
    checkReservationCapacity({ reservationTypeId: data.reservationType }),
  ]);

  const occupancyPercentage = getOccupancyPercentage(existingReservation, capacityCheck);

  const { automaticResponse } = organizationPreferences?.reservationPreferences || {};
  const autoAccept = automaticResponse?.autoAccept === true;
  const autoReject = automaticResponse?.autoReject === true;
  const maxGuest = automaticResponse?.maxGuestPerReservationForAutoAccept;
  // 0 / null / undefined = unlimited (schema default is 0)
  const maxGuestsOk =
    maxGuest == null || Number(maxGuest) === 0 || Number(maxGuest) >= data.partySize;

  // Free-path auto-confirm (global autoAccept wins; ignore type.requireConfirmationToApprove).
  // Precedence: !autoAccept → needsConfirmation; autoReject@≥99 → rejected;
  // autoAccept + ≤90% + maxGuestsOk → confirmed; else needsConfirmation.
  if (!autoAccept) {
    data.status = "needsConfirmation";
  } else if (autoReject && occupancyPercentage >= 99) {
    data.status = "rejected";
  } else if (occupancyPercentage <= 90 && maxGuestsOk) {
    data.status = "confirmed";
  } else {
    data.status = "needsConfirmation";
  }

  const result = await ReservationRepo.createReservation(data, session);

  if (!result?.success) {
    return result; // pass business failure upward
  }

  return {
    success: true,
    reservation: reservationsFormatter(result.reservation, userTimezone),
  };
};

// Populate venue data for reservations (updated for new schema)
const getReservations = async ({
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
}) => {
  try {
    let { reservations, meta } = await ReservationRepo.getReservations({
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
    if (!reservations || reservations.length === 0) {
      return { reservations: [], meta };
    }
    reservations = reservations.map((reservation) => reservationsFormatter(reservation, timezone));
    return {
      reservations,
      meta,
    };
  } catch (error) {
    return {
      reservations: [],
      meta: { totalRecords: 0, currentPage: 1, totalPages: 1, limit: 10 },
    };
  }
};

const getUserReservations = async ({ timezone, page, limit, keyword, userId, date }) => {
  try {
    let { reservations, meta } = await ReservationRepo.getUserReservations({
      timezone,
      page,
      limit,
      keyword,
      userId,
      date,
    });
    if (!reservations || reservations.length === 0) {
      return { reservations: [], meta };
    }

    reservations = reservations.map((reservation) => userReservationsFormatter(reservation, timezone));

    return {
      reservations,
      meta,
    };
  } catch (error) {
    return {
      reservations: [],
      meta: { totalRecords: 0, currentPage: 1, totalPages: 1, limit: 10 },
    };
  }
};

const getUserReservationDetailsService = async (id, timezone) => {
  try {
    // Fetch the reservation by id
    let reservation = await ReservationRepo.getUserReservationDetails(id);
    // Check if the reservation exists
    if (!reservation) {
      return { reservation: null }; // Return null for reservation
    }

    // Evaluate against raw UTC start times before display formatting.
    const eligibility = evaluateCancellationEligibility(
      reservation,
      policyForReservation(reservation, reservation.reservationPreferences?.cancellationPolicy),
    );

    // `id` may be a booking code (RSV-XXXXXX), so key the refund lookup on the
    // reservation that was found.
    const reservationId = reservation._id;

    // Format the reservation if necessary
    reservation = userReservationsFormatter(reservation, timezone);
    reservation.canCancel = eligibility.canCancel;
    // Refund of the prepayment, for "Refund processing" / "Refunded" (Monri v1.9 §7).
    {
      const RefundAttempt = require("../../commonModules/paymentsIntegrations/refunds/RefundAttempt.model");
      const last = await RefundAttempt.findOne({ orderId: reservationId, module: "RESERVATION" })
        .sort({ createdAt: -1 })
        .select("status refundNumber amounts.guestGetsCents amounts.guestRetainedCents approvedAt")
        .lean();
      reservation.refund = last
        ? {
            status: last.status === "approved" ? "refunded" : last.status === "declined" ? "declined" : "processing",
            number: last.refundNumber || null,
            amountCents: last.amounts?.guestGetsCents ?? null,
            cancelFeeCents: last.amounts?.guestRetainedCents ?? null,
            refundedAt: last.approvedAt || null,
          }
        : null;
    }
    reservation.cancellationEligibility = {
      canCancel: eligibility.canCancel,
      reason: eligibility.reason,
      policyEnabled: eligibility.policyEnabled,
      hoursBeforeReservation: eligibility.hoursBeforeReservation,
    };
    // reservation.qrCode = await logQRCode(reservation);

    // Return the reservation object in the response
    return {
      reservation,
    };
  } catch (error) {
    return {
      reservation: null,
      meta: { totalRecords: 0, currentPage: 1, totalPages: 1, limit: 10 },
    };
  }
};

/**
 * HOME — Organizations with Reservations
 */
const getOrganizationsWithReservationsForHomeService = async ({
  userId,
  userLocation,
  radiusKm = 50,
  timezone,
  category,
}) => {
  const organizations = await ReservationRepo.getOrganizationsWithReservationsForHome({
    userId,
    userLocation,
    radiusKm,
    timezone,
    limit: 10,
    category,
  });

  return organizations.map((org) => ({
    ...formatOrganization(org, { timezone, userId }),

    // 🔔 Reservation flags (from repo)
    reservationsAvailable: org.reservationsAvailable ?? false,
    reservationCount: org.reservationCount ?? 0,

    // 🕒 Business hours
    openNow: isOrganizationOpenNow({
      operatingHours: org.operatingHours,
      timezone,
    }),

    //remove operatingHours from response
    operatingHours: undefined,

    // 🧠 Explain block (kept for debug / ranking visibility)
    explain: org.explain,
  }));
};

const getOrganizationReservationsService = async ({ organizationId, timezone }) => {
  try {
    let reservations = await ReservationRepo.getOrganizationReservations({
      organizationId,
      timezone,
    });
    if (!reservations || reservations.length === 0) {
      return { reservations: [] };
    }
    reservations = reservations.map((reservation) => reservationsFormatter(reservation, timezone));
    return reservations;
  } catch (error) {
    return []; // Return empty array on error
  }
};
const transferReservation = async (reservationId, newUserId, userId) => {
  const reservation = await ReservationRepo.getReservationForTransfer(reservationId);

  if (!reservation) {
    return { success: false, message: "reservation_not_found" };
  }

  // must belong to user AND must not be same user
  if (reservation.userId.toString() !== userId.toString() || reservation.userId.toString() === newUserId.toString()) {
    return { success: false, message: "unauthorized_transfer_attempt" };
  }

  // transfer
  reservation.userId = newUserId;

  // ensure array exists
  reservation.transferHistory = reservation.transferHistory || [];

  reservation.transferHistory.push({
    fromUser: userId,
    toUser: newUserId,
    transferDate: new Date(),
  });

  await reservation.save();

  return { success: true, message: "reservation_transferred_successfully" };
};

const acceptReservationChange = async (id, userId) => {
  const reservation = await ReservationRepo.findUserReservationById(id);

  const change = reservation.reservationChanges.find((c) => c.status === "pending");

  if (!change) throw new Error("no_pending_change");

  reservation.timingSlots = change.newTiming;
  change.status = "accepted";

  reservation.reservationChanges.push({
    changedBy: userId,
    action: "accepted",
    status: "completed",
  });

  reservation.status = "confirmed";

  await reservation.save();

  return reservation;
};

const ALLOWED_PAYMENT_STATUSES = new Set(["pending", "paid", "failed", "refunded"]);

/** Coerce legacy/invalid paymentStatus (e.g. "unpaid") so document.save() passes enum validation. */
const normalizePaymentStatusForSave = (reservation) => {
  const current = reservation.paymentDetails?.paymentStatus;
  if (current == null || ALLOWED_PAYMENT_STATUSES.has(current)) return;
  reservation.paymentDetails.paymentStatus =
    Number(reservation.amount || 0) === 0 ? "paid" : "pending";
};

/** The reservation of this guest, and whether it may be cancelled now (booking-time policy). */
const loadOwnCancellable = async (id, userId) => {
  const reservation = await ReservationRepo.findUserReservationById(id);
  if (!reservation || String(reservation.userId) !== String(userId)) {
    const err = new Error("Reservation not found");
    err.statusCode = 404;
    throw err;
  }
  const prefsResult = await getReservationPreferencess({
    organization: reservation.organizationId,
  });
  const cancellationPolicy = policyForReservation(
    reservation,
    prefsResult?.reservationPreferences?.cancellationPolicy || null,
  );
  const eligibility = evaluateCancellationEligibility(reservation, cancellationPolicy);
  return { reservation, eligibility };
};

/**
 * GET /app/reservations/:id/cancel-preview: can the guest cancel, and what comes
 * back (the prepayment less the cancel fee, Monri v1.9 §7).
 */
const getCancelPreview = async (id, userId) => {
  const { reservation, eligibility } = await loadOwnCancellable(id, userId);
  const { guestCancelPreview } = require("../../commonModules/paymentsIntegrations/refunds/reservationCancel");
  const money = eligibility.canCancel ? await guestCancelPreview({ reservation, userId }) : null;
  return {
    canCancel: eligibility.canCancel && !money?.refused,
    reason: eligibility.reason || (money?.refused ? money.refused.code : null),
    hoursBeforeReservation: eligibility.hoursBeforeReservation,
    paid: Boolean(money?.paid),
    refundEnabled: Boolean(money?.refundEnabled),
    prepaidCents: money?.prepaidCents ?? null,
    refundCents: money?.guestGetsCents ?? null,
    cancelFeeCents: money?.cancelFeeCents ?? null,
    paymentMethod: money?.paymentMethod || null,
    cardBrand: money?.cardBrand || null,
    cardLast4: money?.cardLast4 || null,
  };
};

const cancelReservation = async (id, userId) => {
  const { reservation, eligibility } = await loadOwnCancellable(id, userId);
  if (!eligibility.canCancel) {
    // Outside the free window (or not cancellable at all): the app hides Cancel.
    const err = new Error(eligibility.reason || "Reservation cannot be cancelled");
    err.statusCode = 409;
    throw err;
  }

  // A paid prepayment whose refund would be refused (voucher partly spent…) is not cancelled.
  const refunds = require("../../commonModules/paymentsIntegrations/refunds/reservationCancel");
  const money = await refunds.guestCancelPreview({ reservation, userId });
  if (money.refused) {
    const err = new Error(money.refused.code);
    err.statusCode = 409;
    throw err;
  }
  if (money.paid && !money.refundEnabled) {
    // Refunds for guest cancellations are not switched on: keep the old record of the request.
    reservation.reservationChanges.push({ changedBy: userId, action: "refundRequested" });
  }

  reservation.reservationChanges.push({ changedBy: userId, action: "cancelled" });
  reservation.status = "cancelled";

  // Legacy free bookings may store paymentStatus "unpaid" (not in schema enum).
  // Without normalizing, cancel's .save() fails validation on that nested path.
  normalizePaymentStatusForSave(reservation);

  await reservation.save();

  // The cancellation stands if the refund fails; the guest sees "Refund processing".
  const refund = money.paid && money.refundEnabled ? await refunds.afterGuestCancel({ reservation, userId }) : null;
  const out = typeof reservation.toObject === "function" ? reservation.toObject() : reservation;
  out.refund = refund;
  return out;
};

const requestRefund = async (id, userId) => {
  const reservation = await ReservationRepo.findUserReservationById(id);

  if (reservation.paymentDetails.paymentStatus !== "paid") throw new Error("refund_not_allowed");

  reservation.reservationChanges.push({
    changedBy: userId,
    action: "refundRequested",
    status: "pending",
  });

  await reservation.save();
};

const getReservationSlotsService = async ({ userId, date, organizationId, timezone }) => {
  try {
    if (!organizationId) {
      return {
        slots: [],
        message: "Organization is required",
      };
    }

    if (!date) {
      return {
        slots: [],
        message: "Date is required",
      };
    }
    // Assuming slots are generated here
    const data = await ReservationRepo.getReservationSlots({
      userId,
      date,
      organizationId,
      timezone,
    });
    return {
      data,
      message: "Success",
    };
  } catch (error) {
    console.error("Error fetching reservation slots:", error);
    return {
      data: {},
      message: "Error fetching reservation slots",
    };
  }
};

const getTodayReservationVoucherService = async ({ user, filter }) => {
  return ReservationRepo.getTodayReservationVoucher({ user, filter });
};

module.exports = {
  getOrganizationsWithReservationsForHomeService,
  createReservationService,
  getReservations,
  getUserReservations,
  getUserReservationDetailsService,
  getOrganizationReservationsService,
  transferReservation,
  acceptReservationChange,
  cancelReservation,
  getCancelPreview,
  requestRefund,
  getReservationSlotsService,
  getTodayReservationVoucherService,
};
