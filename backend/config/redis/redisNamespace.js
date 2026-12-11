/**
 * One Redis can serve several environments (the env files point dev, prodtest and
 * prod at the same Azure cache). Background jobs and cron locks must stay inside
 * the environment that made them: a worker attached to another database would
 * take the job, find nothing and finish it (an event-cancel refund job did exactly
 * that, Q&A-4 #9).
 *
 * The namespace is REDIS_NAMESPACE when set, else the database name of BASE_URL
 * (pleis-prod-v2, pleis-prod-v5 …), else NODE_ENV. Workers and the API of one
 * deployment share the database, so they share the namespace.
 */
function databaseName(url) {
  const m = String(url || "").match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^?/]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

function redisNamespace() {
  const raw = process.env.REDIS_NAMESPACE || databaseName(process.env.BASE_URL) || process.env.NODE_ENV || "default";
  return String(raw).replace(/[^A-Za-z0-9_.-]/g, "_");
}

/** BullMQ key prefix: queues and their workers must use the same one. */
const bullPrefix = () => `bull:${redisNamespace()}`;

module.exports = { redisNamespace, bullPrefix, databaseName };
