const express = require("express");
const {
  createEvent,
  getEvents,
  updateEvent,
  deleteEvent,
  getEventDetails,
  getEventAnalytics,
  getEventTicketsAnalytics,
  cloneEvent,
  getMinimalEventsInfo,
  getEventTicketings,
  getEventNotifications,
  getEventbycompanyOrganizer,
  getEventRatings,
  getEventsByVenueType,
  getEventsByTag
} = require("./eventController");
const createRateLimiter = require("../../helperUtils/rateLimiter");
const auth = require("../../middlewares/authMiddleware");
const roleMiddleware = require("../../middlewares/roleMiddleware");

const { requireTicketing } = require("../../commonModules/subscriptions/company/moduleAccess");

const router = express.Router();

// Creating, cloning or re-publishing an event needs ticketing in force (plan + billing
// setup fee) and the Company's Billko key (Billko v3.5 §2.2). Admins pass.
const ticketingGate = requireTicketing();
// Only a status change to active publishes: an edit of a live event is not gated.
const publishGate = requireTicketing(async (req) => {
  if (req.body?.basicInfo?.status !== "active") return false;
  const mongoose = require("mongoose");
  if (!mongoose.isValidObjectId(String(req.params.id))) return false;
  const current = await mongoose.model("Event").findById(req.params.id).select("status").lean();
  return Boolean(current) && current.status !== "active";
});

router.use(auth);

// Create a rate limiter for Events
const apiRateLimiter = createRateLimiter("Events");

// Create a new event
router.post("/", roleMiddleware(["organizer", "admin", "manager"]), ticketingGate, createEvent);

// Get all events with paginationx
router.get("/", apiRateLimiter, getEvents);

//getMinimalEventsInfo
router.get("/organization/:organization", apiRateLimiter, getMinimalEventsInfo);
//getMinimalEventsInfo
router.get("/companyOrganizer/:companyOrganizer", apiRateLimiter, getEventbycompanyOrganizer);

//get event details
// Cancel event: refunds every paid ticket purchase (Monri v1.9 §6.10)
router.get("/:id/cancel-preview", roleMiddleware(["organizer", "admin", "manager"]), apiRateLimiter, require("../../commonModules/paymentsIntegrations/refunds/eventCancelRoutes").preview);
router.post("/:id/cancel", roleMiddleware(["organizer", "admin", "manager"]), apiRateLimiter, require("../../commonModules/paymentsIntegrations/refunds/eventCancelRoutes").cancel);

router.get("/:id", getEventDetails);

//get event analytics
router.get("/:id/analytics", getEventAnalytics);
//get event tickets analytics
router.get("/:id/tickets-analytics", getEventTicketsAnalytics);
//get event notificaitons
router.get("/:id/notifications", getEventNotifications);
router.get("/:id/ratting", getEventRatings);

// Update an existing event
router.put("/:id", publishGate, updateEvent);

// Delete a event
router.delete("/:id", deleteEvent);

// Clone an existing event
router.post("/:id/clone", roleMiddleware(["organizer", "admin", "manager"]), ticketingGate, cloneEvent);

router.get("/:id/ticketings", roleMiddleware(["organizer", "admin", "manager"]),apiRateLimiter, getEventTicketings);

router.get("/venue-type/:venueTypeId", apiRateLimiter, getEventsByVenueType);

router.get("/tag/:tagId", apiRateLimiter, getEventsByTag);


module.exports = router;
