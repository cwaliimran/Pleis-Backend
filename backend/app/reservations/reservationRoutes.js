const express = require("express");
const {
  createReservation,
  getReservations,
  getUserReservationDetails,
  getUserReservations,
  transferReservation,
  acceptReservationChange,
  cancelReservation,
  getCancelPreview,
  getReservationSlots,
  getTodayReservationVoucher,
} = require("./reservationController");
const createRateLimiter = require("../../helperUtils/rateLimiter");
const auth = require("../../middlewares/authMiddleware");
const roleMiddleware = require("../../middlewares/roleMiddleware");
const {
  getReservationsV2Calender,
} = require("../../admin/reservation/reservationController");
const {
  getReservationPreferencesForApp,
} = require("../../admin/reservation/reservationPreferences/reservationPreferencesController");
const {
  getReservationTypes,
} = require("../../admin/reservation/reservationType/reservationTypeController");
const {
  getOccasion,
} = require("../../admin/reservation/occasion/occasionController");

const router = express.Router();

router.use(auth);

// Create a rate limiter for Reservations
const apiRateLimiter = createRateLimiter("Reservations");
const apiRateLimiterDetails = createRateLimiter("Reservations/:id");

// Create a new Reservation — registered app users only (not guest)
router.post(
  "/transfer",
  auth,
  roleMiddleware(["user", "admin", "staff", "organizer", "manager"]),
  transferReservation,
);
router.post("/", auth, roleMiddleware(["user", "admin", "staff", "organizer", "manager"]), createReservation);

// Get all Reservations with pagination
router.get("/", auth, getReservations);

router.get(
  "/reservation-preferences",
  apiRateLimiter,
  getReservationPreferencesForApp,
);
router.get("/reservation-types", apiRateLimiter, getReservationTypes);
router.get("/occasion", apiRateLimiter, getOccasion);
router.get("/v2/calender", apiRateLimiter, getReservationsV2Calender);

router.get("/slots", apiRateLimiterDetails, getReservationSlots);
router.get("/voucher", apiRateLimiterDetails, getTodayReservationVoucher);
//get Reservation details
router.get("/details/:id", apiRateLimiterDetails, getUserReservationDetails);

// get all user reservations
router.get("/all", auth, getUserReservations);

//reservation changes and refunds processing
router.post("/:id/accept-change", auth, acceptReservationChange);
router.get("/:id/cancel-preview", auth, apiRateLimiterDetails, getCancelPreview);
router.post("/:id/cancel", auth, cancelReservation);
// router.post("/:id/process-refund", auth, roleMiddleware("admin"), processRefund);

module.exports = router;
