const {
  sendResponse,
  parsePaginationParams,
  validateParams,
  generateMeta,
  getReadableErrorMessage,
  convertDateFormat,
  convertTimezoneToUtc,
} = require("@utils/responseUtil");

const menuItemsService = require("./menuItemsService");
const deliveryOptionsService = require("../../../admin/organizations/deliveryOptions/deliveryOptionsService");
const { getOrganizationPickupSettings } = require("../../../admin/organizations/organizationRepository");

const getMenuItems = async (req, res) => {
  const { status = "active", organization } = req.query;
  let { _id: userId } = req.user;
  try {
    const { organizationDetails, recommended, menu } = await menuItemsService.getMenuItems({
      userId,
      status,
      timezone: req.user?.timezone,
      organization,
    });

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "menu_items_fetched_successfully",
      data: { organization: organizationDetails, recommended, menu },
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: readableError.statusCode,
      translationKey: readableError.message,
      error,
    });
  }
};
const getMenuItemsV2 = async (req, res) => {
  const { status = "active", organization } = req.query;
  let { _id: userId } = req.user;
  try {
    const { organizationDetails, recommended, menu, combos } = await menuItemsService.getMenuItemsV2({
      userId,
      status,
      timezone: req.user?.timezone,
      organization,
    });
    // #18 module gating: the menu stays visible; new orders need Ordering in the Company's plan.
    const { hasModule, companyOfOrganization } = require("../../../commonModules/subscriptions/company/moduleAccess");
    const companyId = await companyOfOrganization(organizationDetails?._id || organization);
    const orderingAvailable = companyId ? await hasModule(companyId, "ordering") : true;
    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "menu_items_fetched_successfully",
      data: { organization: organizationDetails, recommended, menu, combos, orderingAvailable },
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: readableError.statusCode,
      translationKey: readableError.message,
      error,
    });
  }
};

const getRecommendedMenuItems = async (req, res) => {
  const { organization } = req.query;
  let { _id: userId, timezone } = req.user;
  try {
    const { recommended } = await menuItemsService.getHybridRecommendedItems({
      userId,
      timezone,
      organization,
    });

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "recommended_items_fetched_successfully",
      data: recommended,
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: readableError.statusCode,
      translationKey: readableError.message,
      error,
    });
  }
};

const getRecommendedMenuItemsV2 = async (req, res) => {
  const { organization } = req.query;
  let { _id: userId, timezone } = req.user;
  try {
    const { recommended } = await menuItemsService.getRecommendedMenuItemsV2({
      userId,
      timezone,
      organization,
    });

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "recommended_items_fetched_successfully",
      data: recommended,
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: readableError.statusCode,
      translationKey: readableError.message,
      error,
    });
  }
};

const getUpsellMenuItemsV2 = async (req, res) => {
  const { organization } = req.query;
  let { _id: userId, timezone } = req.user;
  try {
    const { recommended } = await menuItemsService.getUpsellMenuItemsV2({
      userId,
      timezone,
      organization,
    });

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "upsell_items_fetched_successfully",
      data: recommended,
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: readableError.statusCode,
      translationKey: readableError.message,
      error,
    });
  }
};

const getMenuItemDetails = async (req, res) => {
  const { id } = req.params;
  const { _id: userId, timezone } = req.user;

  if (
    !validateParams(req, res, {
      pathParams: ["id"],
      objectIdFields: ["id"],
    })
  )
    return;

  try {
    const { menuItem } = await menuItemsService.getMenuItemDetails(id, userId, timezone);
    if (!menuItem) {
      return sendResponse({
        res,
        statusCode: 404,
        translationKey: "menu_item_not_found",
      });
    }

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "menu_item_details_fetched_successfully",
      data: { menuItem },
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: readableError.statusCode,
      translationKey: readableError.message,
      error,
    });
  }
};

const getMenuItemDetailsV2 = async (req, res) => {
  const { id } = req.params;
  const { _id: userId, timezone } = req.user;

  if (
    !validateParams(req, res, {
      pathParams: ["id"],
      objectIdFields: ["id"],
    })
  )
    return;

  try {
    const { menuItem } = await menuItemsService.getMenuItemDetailsV2(id, userId, timezone);
    if (!menuItem) {
      return sendResponse({
        res,
        statusCode: 404,
        translationKey: "menu_item_not_found",
      });
    }

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "menu_item_details_fetched_successfully",
      data: { menuItem },
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: readableError.statusCode,
      translationKey: readableError.message,
      error,
    });
  }
};

const getPickupOptions = async (req, res) => {
  const { organization } = req.params;

  if (
    !validateParams(req, res, {
      pathParams: ["organization"],
      objectIdFields: ["organization"],
    })
  )
    return;

  try {
    const [deliveryOptions, orderingSettings] = await Promise.all([
      deliveryOptionsService.getActiveDeliveryOptions(organization),
      getOrganizationPickupSettings(organization),
    ]);
    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "pickup_options_fetched_successfully",
      data: {
        deliveryOptions,
        paymentMethods: orderingSettings.paymentMethods,
        // #146: "to go" is never offered as a destination, whatever an old setting says
        deliveryMethods: { ...(orderingSettings.deliveryMethods || {}), toGo: false },
        tips: orderingSettings.tips,
        // Same Setting doc placeOrder enforces (also mirrored into paymentMethods)
        appSettings: orderingSettings.appSettings || {},
      },
    });
  } catch (error) {
    const readableError = getReadableErrorMessage(error);
    return sendResponse({
      res,
      statusCode: readableError.statusCode,
      translationKey: readableError.message,
      error,
    });
  }
};

module.exports = {
  getMenuItems,
  getMenuItemsV2,
  getRecommendedMenuItems,
  getRecommendedMenuItemsV2,
  getUpsellMenuItemsV2,
  getMenuItemDetails,
  getMenuItemDetailsV2,
  getPickupOptions,
};
