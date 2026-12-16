const mongoose = require("mongoose");
const { customAlphabet } = require("nanoid");
const generateOrderId = customAlphabet("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", 6);

const OrderItemSchema = new mongoose.Schema({
  menuItem: { type: mongoose.Schema.Types.ObjectId, ref: "MenuItems" },
  quantity: { type: Number, required: true },
  status: {
    type: String,
    enum: ["pending", "confirmed", "rejected"],
    default: "confirmed",
  },
  isdelivered: { type: Boolean, default: false },
  unitPrice: { type: Number },
  unitFinalPrice: { type: Number },
  saleDiscountPerUnit: { type: Number, default: 0 },
  finalPrice: { type: Number, required: true }, // total for that item (with quantity)
  menuItemSnapShot: { type: Object, required: true }, // Full JSON snapshot of the menuItem
});

const OrderComboItemSchema = new mongoose.Schema({
  menuItem: { type: mongoose.Schema.Types.ObjectId, ref: "MenuItems" },
  quantity: { type: Number, default: 1, min: 1 },
  menuItemSnapShot: { type: Object, required: true },
});

const OrderComboSchema = new mongoose.Schema({
  combo: { type: mongoose.Schema.Types.ObjectId, ref: "MenuItemsCombos" },
  quantity: { type: Number, required: true },
  items: [OrderComboItemSchema],
  isdelivered: { type: Boolean, default: false },
  unitPrice: { type: Number, required: true },
  unitFinalPrice: { type: Number, required: true },
  saleDiscountPerUnit: { type: Number, default: 0 },
  finalPrice: { type: Number, required: true },
  comboSnapShot: { type: Object, required: true },
});

const OrdersSchema = new mongoose.Schema(
  {
    orderNumber: {
      type: String,
      index: true,
      default: () => `ORD-${generateOrderId()}`,
    },
    organization: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Organizations",
      required: true,
    },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    items: [OrderItemSchema],
    combos: { type: [OrderComboSchema], default: [] },
    totalPrice: { type: Number, required: true },
    priceBreakdown: {
      type: Object,
      default: null,
      // Example structure:
      // {
      //   itemsTotal: 20,
      //   tax: 1.5,
      //   discount: 2,
      //   finalTotal: 19.5
      // }
    },
    status: {
      type: String,
      enum: [
        "pendingPayment",
        "pending",
        "confirmed",
        "sent",
        "ready",
        "delivered", // fulfilment terminal (doc); prefer over legacy completed
        "completed", // legacy alias of delivered — still accepted
        "cancelled",
        "rejected",
        "preorder",
        "expired",
      ],
      default: "pending",
    },
    lockUntil: {
      type: Date,
      index: true,
    },

    paymentTiming: {
      type: String,
      required: true,
      enum: ["payNow", "payLater"],
      default: "payNow",
    },
    /**
     * Auto-accept + Pay now: order exists while guest pays, but must not appear
     * on staff/admin boards until payment succeeds (Post-Order Screen Flow).
     */
    hideUntilPaid: {
      type: Boolean,
      default: false,
      index: true,
    },

    notes: { type: String, default: "" },

    // #68 / Legal_req_features_2 §1: the method the guest picked on the order
    // confirmation screen. Pleis (Monri): card, applePay, googlePay. At the
    // venue: cash, cardTerminal, other. voucher = voucher covered the whole order.
    paymentMethod: {
      type: String,
      required: true,
      enum: ["applePay", "card", "googlePay", "cash", "cardTerminal", "other", "voucher"],
      default: "card",
    },
    // Recorded payment method value, identical everywhere it is shown:
    // "Card", "Cash", "Other - Voucher", "Other - Voucher + Card" …
    paymentMethodLabel: {
      type: String,
      default: "",
    },
    //with payLater user can add more items to cart
    // for applePay/card order can't be cancelled
    paymentStatus: {
      type: String,
      // unpaidClosed = doc §7.8 walk-away (Delivered + Mark as Unpaid)
      // refunded = Monri v1.4 §6: the whole captured amount went back to the guest
      enum: ["pending", "paid", "failed", "unpaidClosed", "refunded"],
      default: "pending",
    },
    paidAt: {
      type: Date,
      default: null,
    },
    /**
     * Refund of a paid in-app order (Monri v1.4 §6). Full amount only, once.
     * status: pending (claimed / Monri answer unknown / live refunds off),
     *         refunded, failed (Monri declined; retried once after 24 h).
     */
    refund: {
      status: {
        type: String,
        enum: [null, "pending", "refunded", "failed"],
        default: null,
      },
      // order_rejected_after_capture | late_capture | admin_refund
      reasonCode: { type: String, default: null },
      channel: { type: String, enum: [null, "monri", "voucher", "offapp"], default: null },
      amountCents: { type: Number, default: 0 }, // card part sent to Monri
      voucherReleased: { type: Number, default: 0 }, // EUR back on the voucher
      requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      requestedAt: { type: Date, default: null },
      refundedAt: { type: Date, default: null },
      attempts: { type: Number, default: 0 },
      nextRetryAt: { type: Date, default: null },
      // true when Monri's answer is unknown (timeout): never retried blind
      needsOperations: { type: Boolean, default: false },
      lastError: { type: String, default: null },
      monriResponse: { type: mongoose.Schema.Types.Mixed, default: null },
    },
    // Set when a plain (non-fiscal) €0 confirmation email is sent
    plainConfirmationEmailSentAt: {
      type: Date,
      default: null,
    },
    transactionId: {
      type: String,
      default: null,
      index: true,
    },
    orderType: {
      type: String,
      enum: [
        "online",
        "preorder", // Scheduled for later
        "walkIn", // In-store / counter
      ],
      default: "online",
    },
    reservation: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "UserReservations",
      default: undefined,
    },
    // Staff-entered orders carry only pickupType + a typed tableNumber.
    deliveryOption: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "DeliveryOptions",
      required: function () {
        return !this.pickupType;
      },
    },
    pickupType: { type: String },
    tableNumber: {
      type: String,
    },
    reasonForCancellation: {
      type: String,
      default: null,
    },
    reasonForRejection: {
      type: String,
      default: null,
    },
    noteForRejection: {
      type: String,
      default: null,
    },
    noteForCancellation: {
      type: String,
      default: null,
    },
    // #130: the recorded composition of the payment — what funded the order
    // and with which amount. A voucher is a funding component, never the
    // guest's declared method; the amounts sum exactly to the order total.
    paymentComposition: {
      type: [
        {
          _id: false,
          type: { type: String, required: true }, // voucher | card | cash | cardTerminal | other | applePay | googlePay
          amount: { type: Number, required: true },
          reservation: { type: mongoose.Schema.Types.ObjectId, ref: "UserReservations", default: undefined },
        },
      ],
      default: undefined,
    },
    // #129 / #130: Edit order before payment. Every edit keeps the actor, the
    // time, the channel and the previous contents of the order (IAO-34).
    editHistory: {
      type: [
        {
          _id: false,
          at: { type: Date, default: Date.now },
          by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
          byName: { type: String, default: "" },
          byRole: { type: String, default: "" },
          via: { type: String, enum: ["mobile_staff_app", "web_admin_app"], default: "web_admin_app" },
          changes: { type: [String], default: [] },
          previous: { type: Object, default: {} },
          next: { type: Object, default: {} },
        },
      ],
      default: [],
    },
    // #89: Mark as Paid / Mark as Unpaid by staff, only where the venue collects
    // the money. Records the payment type and the staff member who received it
    // (Order Statuses v2.2.2 §3.2; Logging Schema v11.2 payment_log; IAO-32).
    manualPaymentStatus: {
      type: {
        _id: false,
        action: { type: String, enum: ["paid", "unpaidClosed"], required: true },
        paymentMethod: { type: String, default: "" }, // cash | cardTerminal | other | voucher
        paymentMethodLabel: { type: String, default: "" },
        at: { type: Date, default: Date.now },
        by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        byName: { type: String, default: "" },
        byRole: { type: String, default: "" },
        via: { type: String, enum: ["mobile_staff_app", "web_admin_app"], default: "web_admin_app" },
      },
      default: undefined,
    },
    updateHistory: {
      type: [
        {
          updatedAt: { type: Date, default: Date.now },
          updatedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            default: null,
          },
          updateData: { type: Object, default: {} },
        },
      ],
      default: [],
    },
  },
  { timestamps: true },
);

// Ensure tableNumber is only set for tableService orders
OrdersSchema.pre("save", function (next) {
  if (this.pickupType !== "tableService") {
    this.tableNumber = undefined;
  }
  next();
});

// Module pages (Ordering history): the scope's orders, newest first.
OrdersSchema.index({ organization: 1, createdAt: -1 });
OrdersSchema.index({ createdAt: -1 });

module.exports = mongoose.model("MenuOrders", OrdersSchema);
