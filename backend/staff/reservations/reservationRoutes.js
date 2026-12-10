const express = require("express");
const {
  createReservation,
  getUserBookingsByDate,
  updateReservationStatus,
  // getReservations
} = require("./reservationController");
const createRateLimiter = require("../../helperUtils/rateLimiter");
const auth = require("../../middlewares/authMiddleware");

const router = express.Router();

router.post("/", auth, createReservation);

// Get all Reservations with pagination
// router.get("/", auth, getReservations);
router.get("/user", auth, getUserBookingsByDate);

// What cancelling a confirmed reservation costs (refund, fees, penalty)
router.get("/:id/cancel-preview", auth, require("../../commonModules/reservations/reservationCancelPreviewRoute").cancelPreviewHandler);

// Cancel a Reservation
router.put("/:id", auth, updateReservationStatus);


module.exports = router;
