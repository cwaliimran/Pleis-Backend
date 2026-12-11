const { Queue } = require("bullmq");
const connection = require("./connection");
const { bullPrefix } = require("../config/redis/redisNamespace");

// Jobs stay inside the environment (database) that made them; see redisNamespace.js.
const prefix = bullPrefix();

const QUEUE_NAMES = {
  ACTIVE_MENU: "active-menu",
  FISCAL_DOCUMENTS: "fiscal-documents",
  EVENT_CANCEL_REFUNDS: "event-cancel-refunds",
};

const activeMenuQueue = new Queue(QUEUE_NAMES.ACTIVE_MENU, {
  connection,
  prefix,
  skipVersionCheck: true,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: 100,
    removeOnFail: 500,
  },
});

const fiscalDocumentsQueue = new Queue(QUEUE_NAMES.FISCAL_DOCUMENTS, {
  connection,
  prefix,
  skipVersionCheck: true,
  defaultJobOptions: {
    attempts: 8,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: 100,
    removeOnFail: 500,
  },
});

// Organizer cancelled an event: refund every paid ticket purchase (refunds/eventCancel.js).
const eventCancelRefundsQueue = new Queue(QUEUE_NAMES.EVENT_CANCEL_REFUNDS, {
  connection,
  prefix,
  skipVersionCheck: true,
  defaultJobOptions: {
    attempts: 6,
    backoff: { type: "exponential", delay: 30000 },
    removeOnComplete: 100,
    removeOnFail: 500,
  },
});

eventCancelRefundsQueue.on("error", (err) => {
  console.error(`[queue] "${QUEUE_NAMES.EVENT_CANCEL_REFUNDS}" error:`, err.message);
});

async function enqueueEventCancelRefunds({ eventId, actor }) {
  // One job per event at a time; a finished job id is reused, so add a time suffix.
  return eventCancelRefundsQueue.add("refund-event", { eventId: String(eventId), actor }, { jobId: `event-cancel-${eventId}-${Date.now()}` });
}

activeMenuQueue.on("error", (err) => {
  console.error(`[queue] "${QUEUE_NAMES.ACTIVE_MENU}" error:`, err.message);
});

fiscalDocumentsQueue.on("error", (err) => {
  console.error(`[queue] "${QUEUE_NAMES.FISCAL_DOCUMENTS}" error:`, err.message);
});

async function enqueueFiscalDocument({ kind, orderId }) {
  if (!kind || !orderId) return null;
  return fiscalDocumentsQueue.add(
    kind,
    { kind, orderId: String(orderId) },
    { jobId: `${kind}-${orderId}` },
  );
}

module.exports = {
  QUEUE_NAMES,
  prefix,
  activeMenuQueue,
  fiscalDocumentsQueue,
  enqueueFiscalDocument,
  eventCancelRefundsQueue,
  enqueueEventCancelRefunds,
};
