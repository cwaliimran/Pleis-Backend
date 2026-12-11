const { Worker } = require("bullmq");
const connection = require("../connection");
const { QUEUE_NAMES, prefix } = require("../queues");

/** Refunds every paid ticket purchase of a cancelled event (refunds/eventCancel.js). */
const eventCancelRefundsWorker = new Worker(
  QUEUE_NAMES.EVENT_CANCEL_REFUNDS,
  async (job) => {
    const { refundEventPurchases } = require("../../commonModules/paymentsIntegrations/refunds/eventCancel");
    return refundEventPurchases(job.data);
  },
  { connection, prefix, skipVersionCheck: true, concurrency: 1 },
);

eventCancelRefundsWorker.on("completed", (job, result) => {
  console.log(`[event-cancel-refunds] job ${job?.id} done:`, JSON.stringify({ eventId: job?.data?.eventId, ...(result || {}) }));
});

eventCancelRefundsWorker.on("failed", (job, err) => {
  console.error(`[event-cancel-refunds] job ${job?.id} failed:`, JSON.stringify({ eventId: job?.data?.eventId, message: err?.message || String(err) }));
});

module.exports = eventCancelRefundsWorker;
