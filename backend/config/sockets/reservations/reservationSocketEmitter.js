/**
 * Live reservation updates (RESERVATION_UPDATE), the reservation side of
 * orders/orderSocketEmitter.js.
 *
 *   /user/reservations                 room user:{userId}  the guest's own reservations
 *   /staff|admin|organizer/reservations room org:{orgId}   the venue's reservations
 *
 * Payload: { event, reservationId, bookingId, organizationId, status,
 *            paymentStatus, updatedAt, timestamp }
 * It is a signal, not the document: clients update a status badge from it and
 * re-read the detail they show.
 *
 * Emitted from the UserReservations model hooks (attachReservationSocketHooks),
 * so every writer — staff / admin status changes, guest cancel, payment
 * finalizers, refunds, voucher spending — is covered without a call at each
 * site. A write inside a transaction emits only after the commit, so a client
 * that re-reads on the signal never sees the old state; an aborted one emits
 * nothing.
 */
const mongoose = require("mongoose");

const EVENT = "RESERVATION_UPDATE";
const STAFF_NAMESPACES = ["/staff/reservations", "/admin/reservations", "/organizer/reservations"];
const USER_NAMESPACE = "/user/reservations";

// Writes that change only internal bookkeeping are not worth a client re-read.
// (Timestamps add updatedAt and $setOnInsert.createdAt to every update, so they never count on their own.)
const INTERNAL_ONLY_PATHS = new Set(["plainConfirmationEmailSentAt", "updatedAt", "createdAt"]);

const PENDING_KEY = Symbol("pleisReservationSocketPending");

const toId = (value) => {
  if (!value) return null;
  if (value instanceof mongoose.Types.ObjectId) return value.toHexString();
  if (typeof value === "string") return mongoose.Types.ObjectId.isValid(value) ? value : null;
  if (value._id) return toId(value._id);
  return null;
};

let queued = new Set();
let flushScheduled = false;

async function emitNow(ids) {
  const io = global.io;
  if (!io || !ids.length) return;
  const { UserReservations } = require("@UserReservationsModel");
  const rows = await UserReservations.find({ _id: { $in: ids } })
    .select("bookingId userId organizationId status paymentDetails.paymentStatus updatedAt")
    .lean();
  for (const row of rows) {
    const organizationId = toId(row.organizationId);
    const userId = toId(row.userId);
    const payload = {
      event: EVENT,
      reservationId: String(row._id),
      bookingId: row.bookingId || null,
      organizationId,
      status: row.status,
      paymentStatus: row.paymentDetails?.paymentStatus || null,
      updatedAt: row.updatedAt,
      timestamp: Date.now(),
    };
    if (organizationId) {
      for (const ns of STAFF_NAMESPACES) io.of(ns).to(`org:${organizationId}`).emit(EVENT, payload);
    }
    if (userId) io.of(USER_NAMESPACE).to(`user:${userId}`).emit(EVENT, payload);
  }
}

/** Queue reservation ids; one batched emit per tick, so a burst of writes sends one update each. */
function emitReservationUpdates(ids) {
  for (const id of [].concat(ids || [])) {
    const value = toId(id);
    if (value) queued.add(value);
  }
  if (flushScheduled || !queued.size) return;
  flushScheduled = true;
  setImmediate(() => {
    const batch = [...queued];
    queued = new Set();
    flushScheduled = false;
    emitNow(batch).catch((err) => console.error("[reservation-socket] emit failed:", err.message));
  });
}

/** Emit now, or after the commit when the write ran inside a transaction. */
function emitAfterCommit(ids, session) {
  const list = [].concat(ids || []).map(toId).filter(Boolean);
  if (!list.length) return;
  if (!session || typeof session.inTransaction !== "function" || !session.inTransaction()) {
    emitReservationUpdates(list);
    return;
  }
  if (!session[PENDING_KEY]) {
    const pending = new Set();
    session[PENDING_KEY] = pending;
    const commit = session.commitTransaction;
    const abort = session.abortTransaction;
    session.commitTransaction = async function commitTransactionWithReservationEmit(...args) {
      const result = await commit.apply(this, args);
      const done = [...pending];
      pending.clear();
      emitReservationUpdates(done);
      return result;
    };
    session.abortTransaction = async function abortTransactionWithReservationEmit(...args) {
      pending.clear();
      return abort.apply(this, args);
    };
  }
  list.forEach((id) => session[PENDING_KEY].add(id));
}

/** Top-level and $set / $unset / $push … keys an update touches. */
function updatedPaths(update) {
  if (!update || typeof update !== "object") return [];
  if (Array.isArray(update)) return ["*"]; // aggregation pipeline: assume visible
  const paths = [];
  for (const [key, value] of Object.entries(update)) {
    if (key.startsWith("$") && value && typeof value === "object") paths.push(...Object.keys(value));
    else paths.push(key);
  }
  return paths;
}

const isInternalOnly = (paths) => paths.length > 0 && paths.every((p) => INTERNAL_ONLY_PATHS.has(p));

function attachReservationSocketHooks(schema) {
  // Modified paths are gone after save, so read them before.
  schema.pre("save", function rememberModifiedPaths() {
    this.$locals.reservationSocketPaths = this.isNew ? [] : this.modifiedPaths();
  });
  schema.post("save", function onReservationSave(doc) {
    if (isInternalOnly(doc.$locals?.reservationSocketPaths || [])) return;
    emitAfterCommit(doc._id, doc.$session());
  });

  // The hook gets no options: emit on the next tick. Rows of an uncommitted
  // insert are not found then, so nothing is sent for them.
  schema.post("insertMany", function onReservationInsertMany(docs) {
    emitReservationUpdates((docs || []).map((d) => d?._id));
  });

  // findOneAndUpdate also runs for findByIdAndUpdate.
  schema.post("findOneAndUpdate", function onReservationFindOneAndUpdate(doc) {
    if (!doc || isInternalOnly(updatedPaths(this.getUpdate()))) return;
    emitAfterCommit(doc._id, this.getOptions().session);
  });

  // updateOne returns counts only: find the matched id first, since the filter
  // may no longer match once the update is applied.
  schema.pre("updateOne", { document: false, query: true }, async function captureReservationId() {
    if (isInternalOnly(updatedPaths(this.getUpdate()))) return;
    const filter = this.getFilter() || {};
    const direct = toId(filter._id);
    if (direct) {
      this._reservationSocketId = direct;
      return;
    }
    const session = this.getOptions().session || null;
    const match = await this.model.findOne(filter).select("_id").session(session).lean();
    this._reservationSocketId = match?._id ? String(match._id) : null;
  });
  schema.post("updateOne", { document: false, query: true }, function onReservationUpdateOne(result) {
    if (!this._reservationSocketId) return;
    if (result && typeof result.modifiedCount === "number" && result.modifiedCount === 0) return;
    emitAfterCommit(this._reservationSocketId, this.getOptions().session);
  });
}

module.exports = {
  RESERVATION_UPDATE_EVENT: EVENT,
  attachReservationSocketHooks,
  emitReservationUpdates,
};
