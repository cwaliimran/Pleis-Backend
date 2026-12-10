const mongoose = require("mongoose");
const { RecurringEventSchema } = require("./RecurringEventSchema");
const { nanoid } = require("nanoid");
const { LocationSchema } = require("../../shared/locations/locationSchmea");

const eventSchema = new mongoose.Schema(
  {
    publicId: {
      type: String,
      unique: true,
      index: true,
      default: () => nanoid(),
    },
    basicInfo: {
      media: {
        type: {
          type: String,
          enum: ["image", "video"],
          default: "image",
        },
        name: {
          type: String,
          default: "",
        },
        /** 120×120 WebP map pin from first image — generated when media.name changes */
        logoMarker: {
          type: String,
          default: "",
        },
      },
      title: {
        type: String,
        trim: true,
        required: true,
        default: "",
      },
      description: {
        type: String,
        trim: true,
        default: "",
      },
      organization: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organizations",
        required: true,
      },
      venue: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Venues",
        required: true,
      },
      venueLocation: {
        type: LocationSchema,
        default: {},
      },
      categories: {
        type: [{
          type: mongoose.Schema.Types.ObjectId,
          ref: "Categories",
        }],
        default: [],
      },

      tags: {
        type: [{
          type: mongoose.Schema.Types.ObjectId,
          ref: "Tags",
        }],
        default: [],
      },
      partnerOrganization: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organizations",
        default: null,
      }
    },

    schedule: {
      type: {
        type: String,
        enum: ["oneTime"],
        default: "oneTime",
      },
      startDateTime: {
        type: Date,
        required: true,
      },
      endDateTime: {
        type: Date,
      },
      recurringDetails: {
        type: RecurringEventSchema,
        default: null,
      },
    },
    creator: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    companyOrganizer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    status: {
      type: String,
      // cancelled: the organizer cancelled the event; every paid ticket purchase is refunded (Monri v1.9 §6.10)
      enum: ["active", "inactive", "completed", "deleted", "cancelled"],
      default: "active",
    },

    cancellation: {
      cancelledAt: { type: Date, default: null },
      cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      byRole: { type: String, default: null },
      byName: { type: String, default: "" },
      reason: { type: String, default: "" },
      // Set once every paid purchase has its refund started (approved, pending or declined).
      refundsDoneAt: { type: Date, default: null },
      summary: { type: mongoose.Schema.Types.Mixed, default: null },
    },

    recurringMeta: {  // only for recurring events
      isTemplate: {
        type: Boolean,
        default: false,
      },

      parentEvent: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Event",
        default: null,
      },

      occurrenceIndex: {
        type: Number,
        default: 1,
      }
    },

    preOrdersEnabled: {
      type: Boolean,
      default: false,
    },
    feedbackEnabled: {
      type: Boolean,
      default: false,
    },

  },
  {
    timestamps: true,
  }
);

//Add indexes
eventSchema.index({ "basicInfo.venueLocation": '2dsphere' });
eventSchema.index({ "basicInfo.organization": 1, status: 1 });
eventSchema.index({ "basicInfo.venue": 1 });
eventSchema.index({ "basicInfo.tags": 1 });
eventSchema.index({ "basicInfo.categories": 1 });

// eventSchema.index(
//   {
//     "basicInfo.organization": 1,
//     "recurringMeta.parentEvent": 1,
//     "schedule.startDateTime": 1
//   },
//   { unique: true, sparse: true }
// );

//for cron job to notify users
// eventSchema.index({ "schedule.startDateTime": 1, status: 1 });



const Events = mongoose.model("Event", eventSchema);

module.exports = {
  Events,
}
