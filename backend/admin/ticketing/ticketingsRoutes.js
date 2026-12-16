const express = require("express");
const {
  createTicketing,
  getTicketings,
  updateTicketing,
  deleteTicketing,
  getTicketingDetails,
  getOrganizationTicketings,
} = require("./ticketingsController");
const { testPayTicketingOrder } = require("./testPayTicketingOrder");

const auth = require("../../middlewares/authMiddleware");
const roleMiddleware = require("../../middlewares/roleMiddleware");

const router = express.Router();

router.use(auth);

router.post(
  "/orders/:id/test-pay",
  roleMiddleware(["admin"]),
  testPayTicketingOrder,
);

/**
 * @route POST /ticketings
 * @desc Create a new ticketing (Admin, Organizer, Manager only)
 */
// A new ticket type needs ticketing in force (plan + billing setup fee) and the Billko key.
const { requireTicketing } = require("../../commonModules/subscriptions/company/moduleAccess");
router.post("/", roleMiddleware(["admin", "organizer", "manager"]), requireTicketing(), createTicketing);


//getTicketingDetails
router.get("/organization/:id", getOrganizationTicketings);



//getTicketingDetails
router.get("/:id", getTicketingDetails);

/**
 * @route GET /ticketings
 * @desc Get all ticketings (with filters: keyword, status, date, eventId)
 * @access Authenticated
 */
router.get("/", getTicketings);


/**
 * @route PUT /ticketings/:id
 * @desc Update a ticketing (Admin only)
 */
router.put("/:id", roleMiddleware(["admin", "organizer"]), updateTicketing);

/**
 * @route DELETE /ticketings/:id
 * @desc Soft delete a ticketing (Admin only)
 */
router.delete("/:id", roleMiddleware(["admin", "organizer"]), deleteTicketing);

module.exports = router;
