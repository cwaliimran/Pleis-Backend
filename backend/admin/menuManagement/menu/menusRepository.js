// repositories/menuRepository.js
const Menus = require("@MenusModel");
const { getOrganizationIdsByCompanyOrganizer } = require("../../organizations/organizationRepository");
const { default: mongoose } = require("mongoose");
const MenuItems = require("@MenuItemsModel");
const { activeMenuQueue } = require("../../../bullmq/queues");

const activationJobId = (menuId) => `activate-menu-${menuId}`;

/**
 * Date-based auto-activation is only for inactive menus.
 * Draft menus must never become active from a start date — only a manual
 * status change (or creating/updating as inactive) can schedule activation.
 */
async function cancelMenuActivation(menuId) {
  const jobId = activationJobId(menuId);
  const existing = await activeMenuQueue.getJob(jobId);
  if (existing) await existing.remove();
}

async function scheduleMenuActivation(organizationId, menuId, startDate) {
  if (!organizationId || !menuId || !startDate) return;

  await cancelMenuActivation(menuId);

  const delay = new Date(startDate).getTime() - Date.now();
  await activeMenuQueue.add(
    "activate-menu",
    { organizationId: String(organizationId), menuId: String(menuId) },
    {
      delay: Math.max(delay, 0),
      jobId: activationJobId(menuId),
    },
  );
}

/** Schedule only when the menu is inactive and waiting for its start date. */
async function syncMenuActivationSchedule({ organizationId, menuId, startDate, status }) {
  if (status === "inactive" && startDate) {
    await scheduleMenuActivation(organizationId, menuId, startDate);
    return;
  }
  // Draft / active / deleted — never auto-activate from the calendar.
  await cancelMenuActivation(menuId);
}

// Create menu in a transaction and update organization

const createMenu = async (data) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    // Schema stores a single organization id (not an array).
    if (Array.isArray(data.organization)) {
      data.organization = data.organization[0] || null;
    }

    // Only deactivate old menus if organization is provided
    if (data.status === "active" && data.organization) {
      await Menus.updateMany(
        { organization: data.organization, status: "active" },
        { $set: { status: "inactive" } },
        { session }
      );
    }

    // Create new menu
    const menu = new Menus(data);
    await menu.save({ session });

    // Commit before enqueueing so a Redis hiccup cannot leave the HTTP call hanging
    // on an uncommitted transaction.
    await session.commitTransaction();
    session.endSession();

    await syncMenuActivationSchedule({
      organizationId: menu.organization,
      menuId: menu._id,
      startDate: menu.startDate,
      status: menu.status,
    });

    return menu;
  } catch (err) {
    // Rollback transaction if anything fails
    await session.abortTransaction();
    session.endSession();
    throw err;
  }
};

// Get all menus with their assigned organization populated, sorted by createdAt descending
const getMenusWithFilters = async (query = {}, skip = 0, limit = 10) => {
      const menus = await Menus.find(query)
        .populate({
          path: "organization",
          select: "basicInfo.name",
        })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit);

      if (!menus) {
        return [];
      }

      return menus;
    };



// Count by condition
const countMenus = async (query = {}) => {
  return Menus.countDocuments(query);
};

// Find by ID
const findMenuById = async (id) => {
  return Menus.findById(id);
};

// Update and save
const updateMenuData = async (menu, data) => {
  Object.assign(menu, data);

  return await menu.save();
};

// Delete
const deleteMenuById = async (menu) => {

  return await menu.deleteOne();
};

//findByIdAndUpdate
const findByIdAndUpdate = async (id, data) => {

  return Menus.findByIdAndUpdate(id, data, { new: true });
};

//get menus for menu options dropdown where organization is not assigned yet

const getUnassignedMenus = async (userId) => {
  return await Menus.find({
    status: "active",
    organization: { $in: [null, undefined] },
    creator: userId
  });
};


const createDuplicatedMenu = async (menuData, session = null) => {
  const duplicatedMenu = new Menus(menuData);

  return await duplicatedMenu.save({ session });
};

const getMenuItemsByMenuId = async (menuId, session = null) => {
  return await MenuItems.find({ menu: menuId }).session(session);
};

const createDuplicatedMenuItem = async (itemData, session = null) => {
  const duplicatedItem = new MenuItems(itemData);

  return await duplicatedItem.save({ session });
};

//get menu ids by company organizer
const getMenuNamesByCompanyOrganizer = async (companyOrganizer) => {
  const organizationIds = await getOrganizationIdsByCompanyOrganizer(companyOrganizer);
  const menus = await Menus.find({ organization: { $in: organizationIds } })
    .select("_id title")
    .lean();
  return menus;
};

const isOrderingEnabled = async (organizationId) => {
  const org =
    await Menus.findById(organizationId).select("isOrderingEnabled");
    console.log("org", org);
  return org?.isOrderingEnabled || false;
};



module.exports = {
  createMenu,
  getMenusWithFilters,
  countMenus,
  createDuplicatedMenu,
  getMenuItemsByMenuId,
  createDuplicatedMenuItem,
  getUnassignedMenus,
  findMenuById,
  updateMenuData,
  deleteMenuById,
  findByIdAndUpdate,
  getMenuNamesByCompanyOrganizer,
  isOrderingEnabled,
  scheduleMenuActivation,
  cancelMenuActivation,
  syncMenuActivationSchedule,
};
