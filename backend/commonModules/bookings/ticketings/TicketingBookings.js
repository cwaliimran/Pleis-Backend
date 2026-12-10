const mongoose = require("mongoose");
const { customAlphabet } = require("nanoid");
const generateTicketId = customAlphabet('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 6);


const ticketingBookingSchema = new mongoose.Schema(
    {
        ticketBookingId: {
            type: String,
            index: true,
            default: () => `TBK-${generateTicketId()}`, //TBK for Ticketing Booking 
        },
        order: { //reference to the order
            type: mongoose.Schema.Types.ObjectId,
            ref: "TicketingOrder",
            required: true,
            index: true,
        },
        user: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },
        transferHistory: {
            type: [
                {
                    fromUser: {
                        type: mongoose.Schema.Types.ObjectId,
                        ref: "User",
                    },
                    toUser: {
                        type: mongoose.Schema.Types.ObjectId,
                        ref: "User",
                    },
                    transferDate: {
                        type: Date,
                        default: Date.now,
                    },
                },
            ],
            default: [],
        },
        organization: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Organizations",
            required: true,
            index: true,
        },
        companyOrganizer: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            index: true,
        },
        ticket: {
            ticketId: {
                type: mongoose.Schema.Types.ObjectId,
                ref: "Ticketings",
                required: true,
            },

            snapshot: {
                type: mongoose.Schema.Types.Mixed,
                required: true,
            },

            timeSlot: {
                type: String,
                default: null,
            },

            protectionUserDetails: {
                firstName: { type: String, default: "" },
                surName: { type: String, default: "" },
                dob: { type: String, default: "" },
                pid: { type: String, default: "" },
            },
        },

        status: {
            type: String,
            enum: ["pending", "valid", "cancelled", "used"],
            default: "pending",
            index: true,
        },

        // Set when the ticket's price was refunded (the booking is cancelled at the same time).
        refund: {
            number: { type: String, default: null },
            attemptId: { type: mongoose.Schema.Types.ObjectId, default: null },
            refundedAt: { type: Date, default: null },
        },


        checkInHistory: {
            type: [
                {
                    checkedInAt: { type: Date, default: Date.now },
                    scannedBy: {
                        type: mongoose.Schema.Types.ObjectId,
                        ref: "User",
                        default: null
                    },
                    scanKey: String // to identify which QR code scan led to this check-in for sync purposes
                }
            ],
            default: []
        },
        // if this booking is associated with a reservation
        reservationRef: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "UserReservations",
            default: null,
            index: true,
        },
        isFastTrack: {
            type: Boolean,
            default: false,
        },
        pricingPhase: {
            type: String,
            default: "regular"
        }

    },

    { timestamps: true }
);

ticketingBookingSchema.index({
    ticketBookingId: 1,
    "ticket.snapshot.event": 1
});
ticketingBookingSchema.index({
    "checkInHistory.scanKey": 1
});

ticketingBookingSchema.index({
    "ticket.snapshot.event": 1,
    status: 1,
});

// Module pages (Ticketing history): the scope's tickets, newest first.
ticketingBookingSchema.index({ organization: 1, createdAt: -1 });


const TicketingBookings = mongoose.model("TicketingBookings", ticketingBookingSchema);

module.exports = { TicketingBookings };
