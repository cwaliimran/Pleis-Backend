// services/reservationservice.js
const {
  buildKeywordQueryFromModels,
} = require("../../helperUtils/dbUtils/queryUtil");
const {
  generateMeta,
  getCurrentDateInTimezone,
  fireAndForget,
} = require("../../helperUtils/responseUtil");
const {
  reservationsFormatter,
  userReservationsFormatter,
} = require("../../app/reservations/formaters/reservationFormetter");
const {
  userReservationFormatterAdjustDates,
} = require("./formatters/userReservationFormatterAdjustDates");
const Reservations = require("@ReservationsModel");
const { UserReservations } = require("@UserReservationsModel");
const ReservationRepo = require("./reservationRepository");
const mongoose = require("mongoose");
const moment = require("moment-timezone");
const {
  sendResponse,
  parsePaginationParams,
  validateParams,
  getReadableErrorMessage,
  convertTimezoneToUtc,
  getStartAndEndOfMonth,
  getStartAndEndOfWeek,
} = require("@utils/responseUtil");
const { cloneTimingSlots } = require("./utils/cloneTimingSlots");
const { cloneSingleSlot } = require("./utils/cloneSingleSlot");
const {
  sendUserNotifications,
} = require("../../controllers/communicationController");
const { NotificationTypes } = require("../../models/Notifications");
const {
  sendReservationNotification,
  resolveReservationStatusAction,
} = require("../../controllers/notificationHelper/reservationNotificationService");
const { getActiveEventsForOrg } = require("../events/eventRepository");
const {
  EventCheckins,
} = require("../../commonModules/events/EventCheckinsModel");
const {
  formatReservationDates,
} = require("./formatters/reservationDateFormatter");
const { checkReservationAvailability } = require("../../app/reservations/reservationRepository");
const {
  changeReservationStatus,
} = require("../../commonModules/reservations/reservationStatusService");
const {
  validateManualTransition,
  resolveGraceMinutes,
  getNoShowAvailableAt,
} = require("../../commonModules/reservations/reservationLifecycle");

const createReservation = async (data) => {
  let Reservation = await ReservationRepo.createReservation(data);
  return reservationsFormatter(Reservation);
};

// Populate venue data for reservations (updated for new schema)
const getReservations = async ({
  timezone,
  page,
  limit,
  keyword,
  status,
  userId,
  organizationsId,
  date,
  range,
}) => {
  const skip = limit === 0 ? 0 : (page - 1) * limit;
  let { reservations, meta } = await ReservationRepo.getReservations({
    timezone,
    page,
    limit,
    keyword,
    status,
    userId,
    organizationsId,
    date,
    range,
    skip,
  });

  return {
    reservations,
    meta,
  };
};
const getavailableReservations = async ({
  timezone,
  page,
  limit,
  keyword,
  status,
  userId,
  organizationsId,
  date,
  range,
}) => {
  const skip = limit === 0 ? 0 : (page - 1) * limit;
  let { reservations, meta } = await ReservationRepo.getavailableReservations({
    timezone,
    page,
    limit,
    keyword,
    status,
    userId,
    organizationsId,
    date,
    range,
    skip,
  });

  return {
    reservations,
    meta,
  };
};
const updateReservation = async (id, data) => {
  const Reservation = await ReservationRepo.findReservationById(id);
  if (!Reservation) {
    return { error: "Reservation_not_found" };
  }

  // -----------------------------
  // VALIDATIONS
  // -----------------------------
  if (data.conditionType) {
    // Utility for null/undefined check
    const isNil = (v) => v === null || v === undefined;

    // Optional normalization (prevents "" issues from frontend)
    if (data.amount === "") data.amount = null;
    if (data.customText === "") data.customText = null;

    const amountMissing = isNil(data.amount);
    const customTextMissing = !data.customText;

    // Condition type changed
    if (Reservation.conditionType !== data.conditionType) {
      if (data.conditionType === "minimumSpendOnLocation") {
        if (amountMissing && customTextMissing) {
          return {
            error:
              "amount_or_customText_is_required_when_conditionType_changes_to_minimumSpendOnLocation.",
          };
        }

        if (amountMissing) {
          return {
            error:
              "amount_is_required_when_conditionType_changes_and_is_not_minimumSpendOnLocation.",
          };
        }
      }
    }

    // Ticket requirement validation
    if (data.conditionType === "ticketRequirement" && !data.ticketType) {
      return {
        error:
          "ticket_type_is_required_when_conditionType_is_ticketRequirement.",
      };
    }

    // Custom text validation
    if (data.conditionType === "customText" && !data.customText) {
      return {
        error: "custom_text_is_required_when_conditionType_is_customText.",
      };
    }
  }

  // -----------------------------
  // ALLOWED FIELDS
  // -----------------------------
  const allowedFields = [
    "name",
    "availableReservations",
    "maxCapacityPerReservation",
    "conditionType",
    "amount",
    "minimumSpend",
    "prepayAmount",
    "ticketType",
    "customText",
    "timingSlots",
    "taxPercentage",
    "needsConfirmation",
    "optionalEventId",
    "status",
    "organizationId",
    "reservationType",
    "notes",
    "bonusPoints",
    "ageRestricted",
  ];

  // -----------------------------
  // TIMING SLOTS UPDATE
  // -----------------------------
  if (data.timingSlots) {
    if (!Reservation.timingSlots) {
      Reservation.timingSlots = { enabled: false, dateTimeSlots: [] };
    }

    if (data.timingSlots.enabled !== undefined) {
      Reservation.timingSlots.enabled = data.timingSlots.enabled;
    }

    if (Array.isArray(data.timingSlots.dateTimeSlots)) {
      Reservation.timingSlots.dateTimeSlots = data.timingSlots.dateTimeSlots;
    }
  }

  // -----------------------------
  // APPLY UPDATE FIELDS
  // -----------------------------
  const updateData = {};
  for (const key of allowedFields) {
    if (data[key] !== undefined) {
      updateData[key] = data[key];
    }
  }

  if (Object.keys(updateData).length === 0) {
    return Reservation;
  }

  Object.assign(Reservation, updateData);
  await Reservation.save();

  return reservationsFormatter(Reservation);
};

const deleteReservation = async (id) => {
  const updated = await ReservationRepo.findByIdAndUpdate(id, {
    status: "deleted",
  });
  if (!updated) return null;
  return true;
};

const getReservationDetails = async (id) => {
  const Reservation = await ReservationRepo.findReservationById(id);
  if (!Reservation) return null;
  return reservationsFormatter(Reservation);
};

const getUserReservations = async ({
  timezone,
  page,
  limit,
  keyword,
  status,
  userId,
  organizationsId,
  date,
  range,
  reservationId,
}) => {
  const skip = limit === 0 ? 0 : (page - 1) * limit;
  const today = getCurrentDateInTimezone({ timezone, isDateOnly: true });
  let { reservations, meta } = await ReservationRepo.getUserReservations({
    timezone,
    page,
    limit,
    keyword,
    status,
    userId,
    organizationsId,
    date,
    range,
    today,
    skip,
    reservationId,
  });

  return {
    reservations,
    meta,
  };
};

const updateUserReservationStatus = async (
  id,
  value,
  changedBy,
  { companyOrganizer = null, organizationIds = null, via = "admin" } = {},
) =>
  changeReservationStatus({
    id,
    status: value,
    actorId: changedBy,
    via,
    companyOrganizer,
    organizationIds,
  });

/**
 * New date/time for the guest's "Reservation Time Updated" text, in the guest's
 * timezone (the one the app shows reservations in): "24 Nov 2026, 08:00",
 * or just the date when the type has no time slots.
 */
const formatTimingForGuest = async (reservation) => {
  const day = reservation?.timingSlots?.dateTimeSlots?.[0];
  if (!day?.date) return "";
  let timezone = "UTC";
  if (reservation.userId) {
    const { User } = require("@UserModel");
    const guest = await User.findById(reservation.userId).select("timezone").lean();
    if (guest?.timezone && moment.tz.zone(guest.timezone)) timezone = guest.timezone;
  }
  const start = day.timeSlots?.[0]?.startTime;
  return start
    ? moment(start).tz(timezone).format("D MMM YYYY, HH:mm")
    : moment.utc(day.date).format("D MMM YYYY");
};

const updateUserReservation = async (data) => {
  const UserReservation = await ReservationRepo.findUserReservationById(
    data.id,
  );

  if (!UserReservation) return null;

  const allowedFields = [
    "firstName",
    "lastName",
    "phoneNumber",
    "partySize",
    "reservationType",
    "timingSlots",
    "notes",
    "numberOfTables",
    "conditionType",
    "amount",
    "email",
  ];

  const previousStatus = UserReservation.status;

  // Status changes from the edit form follow the same lifecycle as the row actions
  // (prototype v3.2: the status field offers only the transitions allowed from
  // the current status). Validate up front so nothing is saved on a refused change.
  const requestedStatus =
    data.status !== undefined && data.status !== null && data.status !== previousStatus
      ? data.status
      : null;
  if (requestedStatus) {
    let graceMinutes;
    if (requestedStatus === "noShow") {
      const ReservationPreferences = require("@ReservationPreferencesModel");
      const prefs = await ReservationPreferences.findOne({
        organization: UserReservation.organizationId,
      })
        .select("noShowPolicy")
        .lean();
      graceMinutes = resolveGraceMinutes(prefs);
    }
    const effectiveStatus =
      requestedStatus === "confirmed" &&
      previousStatus === "needsConfirmation" &&
      Number(UserReservation.amount || 0) > 0
        ? "pendingPayment"
        : requestedStatus;
    const check = validateManualTransition({
      reservation: UserReservation,
      nextStatus: effectiveStatus,
      graceMinutes,
    });
    if (!check.ok) return { error: check.translationKey };
  }
  const previousSnapshot = {
    firstName: UserReservation.firstName,
    lastName: UserReservation.lastName,
    phoneNumber: UserReservation.phoneNumber,
    partySize: UserReservation.partySize,
    reservationType: String(UserReservation.reservationType || ""),
    notes: UserReservation.notes,
    numberOfTables: UserReservation.numberOfTables,
    conditionType: UserReservation.conditionType,
    amount: UserReservation.amount,
    email: UserReservation.email,
    status: UserReservation.status,
  };

  const checkAvailability = await ReservationRepo.checkReservationAvailabilityForUpdate({
    reservationId: data.id,
    organizationId: UserReservation.organizationId,
    payload: data,
  });
  if (checkAvailability.allowed=== false) {
    return { error: checkAvailability.message };
  }

  const capacityChanges = new Set(checkAvailability.changes || []);
  const timingActuallyChanged = capacityChanges.has("timing");

  // -----------------------------
  // Detect timing change
  // -----------------------------
  let oldTiming = null;
  let timingChanged = false;

  if (data.timingSlots && timingActuallyChanged) {
    oldTiming = JSON.parse(JSON.stringify(UserReservation.timingSlots));

    if (!UserReservation.timingSlots) {
      UserReservation.timingSlots = {
        enabled: false,
        dateTimeSlots: [],
      };
    }

    if (data.timingSlots.enabled !== undefined) {
      UserReservation.timingSlots.enabled = data.timingSlots.enabled;
    }

    if (Array.isArray(data.timingSlots.dateTimeSlots)) {
      UserReservation.timingSlots.dateTimeSlots =
        data.timingSlots.dateTimeSlots;
    }

    timingChanged = true;
  }

  // -----------------------------
  // Apply simple updates
  // -----------------------------
  const updateData = {};
  for (const key of allowedFields) {
    if (data[key] !== undefined && key !== "timingSlots") {
      updateData[key] = data[key];
    }
  }

  Object.assign(UserReservation, updateData);

  // -----------------------------
  // Save history if timing changed
  // -----------------------------
  if (timingChanged) {
    UserReservation.reservationChanges =
      UserReservation.reservationChanges || [];

    UserReservation.reservationChanges.push({
      changedBy: data.userId || null,
      oldTiming,
      newTiming: UserReservation.timingSlots,
      action: "timingChanged",
      status: "completed",
      createdAt: new Date(),
    });
  }

  await UserReservation.save();

  let statusChanged = false;
  if (requestedStatus) {
    const statusResult = await changeReservationStatus({
      id: UserReservation._id,
      status: requestedStatus,
      actorId: data.userId || null,
      via: "admin",
    });
    if (!statusResult.ok) return { error: statusResult.translationKey };
    UserReservation.status = statusResult.reservation.status;
    statusChanged = true;
  }

  const detailsChanged = Object.keys(previousSnapshot).some((key) => {
    if (key === "status") return false;
    const nextVal = UserReservation[key];
    const prevVal = previousSnapshot[key];
    if (key === "reservationType") {
      return String(nextVal || "") !== String(prevVal || "");
    }
    return String(nextVal ?? "") !== String(prevVal ?? "");
  });

  // -----------------------------
  // Notify user (status > timing > details)
  // -----------------------------
  // The status notification (D-04) is sent by changeReservationStatus.
  if (UserReservation.userId && !statusChanged && (timingChanged || detailsChanged)) {
    if (timingChanged) {
      const newTiming = await formatTimingForGuest(UserReservation);
      fireAndForget(
        sendReservationNotification({
          reservationId: UserReservation._id,
          action: "RESERVATION_TIMING_CHANGED",
          context: { newTiming },
        }),
        "RESERVATION_TIMING_CHANGED_NOTIFICATION",
      );
    } else {
      await sendUserNotifications({
        recipientIds: [UserReservation.userId.toString()],
        titleKey: "reservation_updated_title",
        bodyKey: "reservation_updated_details_body",
        data: {
          type: NotificationTypes.RESERVATION_UPDATE,
          objectType: "userreservations",
        },
        sender: data.userId,
        objectId: UserReservation._id,
      });
    }
  }

  return {
    message: "Reservation updated successfully",
    reservation: UserReservation,
  };
};

const getCalendarReservationsService = async ({
  timezone,
  companyOrganizer,
  organization,
  date,
}) => {
  let { reservations } = await ReservationRepo.getCalendarReservations({
    timezone,
    companyOrganizer,
    organization,
    date,
  });

  return {
    reservations,
  };
};

const copyUserReservations = async ({
  reservations,
  dates,
  timezone,
  copiedBy,
}) => {
  const reservationIds = reservations.map(
    (id) => new mongoose.Types.ObjectId(id),
  );

  // 1️⃣ Fetch source reservations
  const sourceReservations =
    await ReservationRepo.findUserReservationsByIds(reservationIds);

  if (!sourceReservations.length) {
    throw new Error("No reservations found to copy");
  }

  const docsToInsert = [];

  // 2️⃣ Clone per date
  for (const source of sourceReservations) {
    for (const targetDate of dates) {
      const cloned = { ...source };

      // ❌ Remove Mongo-managed fields
      cloned.transferHistory = [];
      delete cloned._id;
      delete cloned.createdAt;
      delete cloned.updatedAt;
      delete cloned.__v;

      // ✅ Optional audit metadata
      cloned.clonedFromReservationId = source._id;
      cloned.clonedBy = copiedBy;

      // ✅ Update timing slots (date + times)
      cloned.timingSlots = cloneTimingSlots({
        timingSlots: source.timingSlots,
        targetDate,
        timezone,
      });

      docsToInsert.push(cloned);
    }
  }

  // 3️⃣ Bulk insert
  let reservationsItems =
    await ReservationRepo.insertUserReservations(docsToInsert);
  return reservationsItems.map((res) => reservationsFormatter(res, timezone));
};

const copyReservationSlots = async ({
  reservationIds,
  targetDate,
  startTime,
  reservationType,
  timezone,
  copiedBy,
}) => {
  if (!Array.isArray(reservationIds) || reservationIds.length === 0) {
    throw new Error("reservationIds must be a non-empty array");
  }

  /* --------------------------------
     1️⃣ Convert to ObjectIds
     -------------------------------- */
  const objectIds = reservationIds.map((id) => new mongoose.Types.ObjectId(id));

  /* --------------------------------
     2️⃣ Fetch all reservations at once
     -------------------------------- */
  const sources =
    await ReservationRepo.findUserReservationsByIdsLean(objectIds);
  /* --------------------------------
     3️⃣ Validate all exist
     -------------------------------- */
  if (sources.length !== reservationIds.length) {
    const foundIds = sources.map((s) => s._id.toString());
    const missingIds = reservationIds.filter((id) => !foundIds.includes(id));

    throw new Error(`Reservations not found: ${missingIds.join(", ")}`);
  }

  /* --------------------------------
     4️⃣ Clone reservations
     -------------------------------- */
  const docsToInsert = [];

  for (const source of sources) {
    const cloned = { ...source };

    // ❌ Remove Mongo-managed fields
    delete cloned._id;
    delete cloned.createdAt;
    delete cloned.updatedAt;
    delete cloned.__v;

    // ✅ Update business fields
    // cloned.reservationType = reservationType;
    const reservationId =
      await ReservationRepo.getReservationTypeId(reservationType);
    cloned.reservationId = reservationId;
    cloned.transferHistory = [];
    cloned.clonedFromReservationId = source._id;
    cloned.clonedBy = copiedBy;

    // ✅ Clone only one slot
    cloned.timingSlots = cloneSingleSlot({
      timingSlots: source.timingSlots,
      targetDate,
      startTime,
      timezone,
    });

    docsToInsert.push(cloned);
  }

  /* --------------------------------
     5️⃣ Bulk Insert
     -------------------------------- */
  const insertedReservations =
    await ReservationRepo.insertManyUserReservations(docsToInsert);

  //TODO notify user about time change

  /* --------------------------------
     6️⃣ Format response
     -------------------------------- */
  return insertedReservations.map((reservation) =>
    reservationsFormatter(reservation, timezone),
  );
};

const changeUsersReservationsTiming = async ({
  reservationIds,
  startTime,
  endTime,
  timezone,
}) => {
  if (!Array.isArray(reservationIds) || reservationIds.length === 0) {
    throw new Error("reservationIds must be a non-empty array");
  }

  const objectIds = reservationIds.map((id) => new mongoose.Types.ObjectId(id));

  /* --------------------------------
     1️⃣ Fetch reservations
     -------------------------------- */
  const reservations =
    await ReservationRepo.findUserReservationsByIds(objectIds);

  if (!reservations.length) {
    throw new Error("Reservations not found");
  }

  /* --------------------------------
     2️⃣ Prepare bulk operations
     -------------------------------- */
  const bulkOps = [];
  const updatedDocs = [];

  for (const reservation of reservations) {
    if (!reservation.timingSlots?.dateTimeSlots?.length) continue;

    const block = reservation.timingSlots.dateTimeSlots[0];
    const slot = block.timeSlots[0];
    if (!slot) continue;

    // Save old timing
    const oldTiming = JSON.parse(JSON.stringify(reservation.timingSlots));

    const slotDate = moment(block.date).tz(timezone).format("YYYY-MM-DD");

    const newStart = moment
      .tz(`${slotDate} ${startTime}`, "YYYY-MM-DD hh:mm A", timezone)
      .utc()
      .toDate();

    const newEnd = moment
      .tz(`${slotDate} ${endTime}`, "YYYY-MM-DD hh:mm A", timezone)
      .utc()
      .toDate();

    // Apply new timing locally
    reservation.timingSlots.dateTimeSlots[0].timeSlots[0].startTime = newStart;
    reservation.timingSlots.dateTimeSlots[0].timeSlots[0].endTime = newEnd;

    // Save change history
    reservation.reservationChanges = reservation.reservationChanges || [];

    reservation.reservationChanges.push({
      changedBy: reservation.companyOrganizer,
      oldTiming,
      newTiming: reservation.timingSlots,
      action: "timingChanged",
      status: "pending",
      createdAt: new Date(),
    });

    bulkOps.push({
      updateOne: {
        filter: { _id: reservation._id },
        update: {
          $set: {
            timingSlots: reservation.timingSlots,
          },
          $push: {
            reservationChanges: {
              changedBy: reservation.companyOrganizer,
              oldValue: oldTiming,
              newValue: reservation.timingSlots,
              action: "timingChanged",
              reason: "Reservation timing updated by organizer",
              createdAt: new Date(),
            },
          },
        },
      },
    });

    updatedDocs.push(reservation);
  }

  /* --------------------------------
     3️⃣ Execute bulk update
     -------------------------------- */
  if (bulkOps.length) {
    //TODO notify user about time change
    await ReservationRepo.bulkUpdateUserReservations(bulkOps);
    // bulkWrite skips the model's socket hooks: tell the apps about the new times.
    require("../../config/sockets/reservations/reservationSocketEmitter").emitReservationUpdates(
      updatedDocs.map((r) => r._id),
    );
  }

  const recipientIds = reservations
    .map((r) => r.userId)
    .filter(Boolean)
    .map((id) => id.toString());

  if (recipientIds.length) {
    sendUserNotifications({
      recipientIds,
      titleKey: "reservation_time_updated_title",
      bodyKey: "reservation_time_updated_body",
      data: {
        type: NotificationTypes.RESERVATION_UPDATE,
        objectType: "userreservations",
      },
      sender: reservations[0]?.companyOrganizer?.toString() || null,
      objectId: reservations[0]?._id?.toString() || null,
    })
      .then(() => { })
      .catch((err) =>
        console.error("Error sending notifications in background:", err),
      );
  }

  /* --------------------------------
     4️⃣ Format response
     -------------------------------- */
  return updatedDocs.map((item) =>
    userReservationFormatterAdjustDates(item, timezone),
  );
};
const combineDateTime = (date, time, timezone) => {
  const combined = `${date} ${time}`;
  return convertTimezoneToUtc(combined, timezone, "YYYY-MM-DD HH:mm");
};
const getReservationsV2 = async ({
  page,
  limit,
  status,
  isNew,
  companyOrganizer,
  organizationsId,
  date,
  timezone,
  reservationType,
  startTime,
}) => {
  let endTime = null;
  if (date && startTime) {
    startTime = combineDateTime(date, startTime, timezone);

    endTime = moment
      .utc(startTime)
      .add(1, "hour")
      .format("YYYY-MM-DDTHH:mm:ss.SSSZ");
  }
  const skip = limit === 0 ? 0 : (page - 1) * limit;
  let { reservations, meta } = await ReservationRepo.getReservationsV2({
    page,
    limit,
    status,
    isNew,
    companyOrganizer,
    organizationsId,
    date,
    skip,
    timezone,
    reservationType,
    startTime,
    endTime,
  });

  reservations = await attachNoShowAvailability(reservations);

  return {
    reservations: formatReservationDates(reservations, timezone),
    meta,
  };
};

/**
 * #93: tells the list when "Mark as no-show" becomes available
 * (slot start + the venue's No-show policy grace period).
 */
const attachNoShowAvailability = async (reservations = []) => {
  const confirmed = reservations.filter((r) => r.status === "confirmed");
  if (!confirmed.length) return reservations;

  const ReservationPreferences = require("@ReservationPreferencesModel");
  const orgIds = [
    ...new Set(
      confirmed.map((r) => String(r.organizationId?._id || r.organizationId || "")).filter(Boolean),
    ),
  ].map((id) => new mongoose.Types.ObjectId(id));
  const prefs = await ReservationPreferences.find({ organization: { $in: orgIds } })
    .select("organization noShowPolicy")
    .lean();
  const graceByOrg = new Map(prefs.map((p) => [String(p.organization), resolveGraceMinutes(p)]));

  const now = new Date();
  return reservations.map((r) => {
    if (r.status !== "confirmed") return r;
    const orgId = String(r.organizationId?._id || r.organizationId || "");
    const graceMinutes = graceByOrg.get(orgId) ?? resolveGraceMinutes(null);
    const availableAt = getNoShowAvailableAt(r, graceMinutes);
    return {
      ...r,
      noShowGraceMinutes: graceMinutes,
      noShowAvailableAt: availableAt,
      canMarkNoShow: Boolean(availableAt && now >= availableAt),
    };
  });
};

const getWeekRange = (date, timezone) => {
  // ISO week bounds in the user's timezone, returned as UTC instants
  // so they match timezone-local midnights stored on dateTimeSlots.date.
  const start = moment.tz(date, timezone).startOf("isoWeek").utc().toDate();
  const end = moment
    .tz(date, timezone)
    .startOf("isoWeek")
    .add(1, "week")
    .utc()
    .toDate();
  return { start, end };
};
const getReservationsV2Calender = async ({
  timezone,
  companyOrganizer,
  organization,
  date,
}) => {
  const { start, end } = getWeekRange(date, timezone);
  let { reservations, meta } = await ReservationRepo.getReservationsV2Calender({
    timezone,
    companyOrganizer,
    organization,
    start,
    end,
  });
  return {
    reservations: formatReservationDates(reservations, timezone),
    meta,
  };
};
module.exports = {
  copyReservationSlots,
  createReservation,
  getReservations,
  updateReservation,
  getReservationDetails,
  deleteReservation,
  getUserReservations,
  updateUserReservationStatus,
  updateUserReservation,
  getavailableReservations,
  getCalendarReservationsService,
  copyUserReservations,
  changeUsersReservationsTiming,
  getReservationsV2,
  getReservationsV2Calender,
};
