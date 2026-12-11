const { Worker } = require("bullmq");
const connection = require("../connection");
const { QUEUE_NAMES, prefix } = require("../queues");
const mongoose = require("mongoose");
const Menus = require("@MenusModel");

/**
 * Promote an inactive menu to active when its start date arrives.
 * Draft menus are never activated here — only inactive → active by date.
 */
async function activateMenuForOrganization(organizationId, menuId) {
  const existing = await Menus.findById(menuId).select("status organization").lean();
  if (!existing) {
    throw new Error(`Menu not found: ${menuId}`);
  }

  // Draft (and already-active / deleted) must not flip from a scheduled date.
  if (existing.status !== "inactive") {
    return {
      organizationId,
      menuId,
      skipped: true,
      reason: `status_is_${existing.status}`,
    };
  }

  const orgId = organizationId || existing.organization;
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    // 1. Deactivate every OTHER menu currently active for this organization
    await Menus.updateMany(
      { organization: orgId, status: "active", _id: { $ne: menuId } },
      { $set: { status: "inactive" } },
      { session },
    );

    // 2. Activate only if it is still inactive (guards against races)
    const menu = await Menus.findOneAndUpdate(
      { _id: menuId, status: "inactive" },
      { $set: { status: "active" } },
      { session, new: true },
    );

    if (!menu) {
      await session.abortTransaction();
      session.endSession();
      return {
        organizationId: orgId,
        menuId,
        skipped: true,
        reason: "no_longer_inactive",
      };
    }

    await session.commitTransaction();
    session.endSession();

    return {
      organizationId: orgId,
      menuId,
      activatedAt: new Date().toISOString(),
    };
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    throw err; // let it bubble up so BullMQ's retry logic kicks in
  }
}

function validatePayload(data) {
  if (!data || typeof data !== "object") {
    throw new Error("Job data is missing or invalid");
  }
  if (!data.organizationId) {
    throw new Error("organizationId is required");
  }
  if (!data.menuId) {
    throw new Error("menuId is required");
  }
}

const activeMenuWorker = new Worker(
  QUEUE_NAMES.ACTIVE_MENU,
  async (job) => {
    validatePayload(job.data);
    const { organizationId, menuId } = job.data;
    return activateMenuForOrganization(organizationId, menuId);
  },
  {
    connection,
    prefix,
    skipVersionCheck: true,
    concurrency: 5,
  },
);

activeMenuWorker.on("completed", (job, result) => {
 
});

activeMenuWorker.on("failed", (job, err) => {
 
});

activeMenuWorker.on("error", (err) => {
 
});

module.exports = activeMenuWorker;
