const {
  sendResponse,
  parsePaginationParams,
  validateParams,
  generateMeta,
  getReadableErrorMessage,
} = require("@utils/responseUtil");
const moment = require("moment");

const menusService = require("./menusService");

const createMenu = async (req, res) => {
  const {
    title,
    description = "",
    organization,
    companyOrganizer,
    status = "draft",
    startDate,
    venue,
  } = req.body;
  if (
    !validateParams(req, res, {
      rawData: ["title"],
      objectIdFields: ["organization"],
    })
  )
    return;

  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  if (
    !startDate ||
    !DATE_RE.test(startDate) ||
    !moment(startDate, "YYYY-MM-DD", true).isValid()
  ) {
    return sendResponse({
      res,
      statusCode: 400,
      translationKey: "start_date_invalid_format",
    });
  }

  // Create never accepts Active — only Draft or Inactive. Active is an edit-only transition
  // (or date-based activation from Inactive).
  if (!["draft", "inactive"].includes(status)) {
    return sendResponse({
      res,
      statusCode: 400,
      translationKey: "menu_create_status_must_be_draft_or_inactive",
    });
  }

  if (moment(startDate, "YYYY-MM-DD", true).isBefore(moment().startOf("day"))) {
    return sendResponse({
      res,
      statusCode: 400,
      translationKey: "start_date_cannot_be_in_the_past",
    });
  }

  let data = {
    title,
    description,
    organization,
    status,
    creator: companyOrganizer || req.user._id,
    startDate,
    venue,
  };

  try {
    const menu = await menusService.createMenu(data);
    if (!menu) {
      return sendResponse({
        res,
        statusCode: 400,
        translationKey: "menu_creation_failed",
      });
    }
    return sendResponse({
      res,
      statusCode: 201,
      translationKey: "menu_created_successfully",
      data: menu,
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

const getMenus = async (req, res) => {
  const { page, limit } = parsePaginationParams(req);
  let {
    keyword,
    status,
    organizations,
    date,
    companyOrganizer,
    venue,
    sortBy,
    sortOrder,
    summary,
  } = req.query;
  try {
    const SORT_FIELDS = [
      "title",
      "description",
      "createdAt",
      "organizationName",
      "startDate",
      "createdAt",
      "venue",

    ];
    const SORT_ORDERS = ["asc", "desc"];
    if (
      (sortBy && !SORT_FIELDS.includes(sortBy)) ||
      (sortOrder && !SORT_ORDERS.includes(sortOrder))
    ) {
      const key =
        sortBy && !SORT_FIELDS.includes(sortBy)
          ? "invalid_sort_by_field"
          : "invalid_sort_order";
      return sendResponse({ res, statusCode: 400, translationKey: key });
    }

    if ((sortBy && !sortOrder) || (!sortBy && sortOrder)) {
      const key = sortBy
        ? "sort_order_required_when_sort_by_is_provided"
        : "sort_by_required_when_sort_order_is_provided";
      return sendResponse({ res, statusCode: 400, translationKey: key });
    }

    // arse organizations if it’s a JSON string (e.g. '["id1","id2"]')
    // if (typeof organizations === "string") {
    //   try {
    //     organizations = JSON.parse(organizations);
    //   } catch (e) {}
    // }

    // // Ensure it's an array or undefined
    // if (!Array.isArray(organizations)) {
    //   organizations = undefined;
    // }
    let menus = null;
    let meta = null;
    if(req.user.userType === "organizer" && !companyOrganizer){
      companyOrganizer = req.user._id;
    }
    if (!summary) {
      ({ menus, meta } = await menusService.getMenus({
        page,
        limit,
        keyword,
        status,
        organizations,
        companyOrganizer,
        date,
        sortBy,
        sortOrder,
        venue,
      }));
    } else if (summary) {
      ({ menus, meta } = await menusService.getMenusSummary({
        page,
        limit,
        keyword,
        status,
        organizations,
        companyOrganizer,
        date,
        sortBy,
        sortOrder,
      }));
    }

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "menus_fetched_successfully",
      data: menus,
      meta,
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

const getMenuDetails = async (req, res) => {
  const { id } = req.params;

  if (
    !validateParams(req, res, {
      pathParams: ["id"],
      objectIdFields: ["id"],
    })
  )
    return;

  try {
    const menu = await menusService.getMenuDetails(id);
    if (!menu) {
      return sendResponse({
        res,
        statusCode: 404,
        translationKey: "menu_not_found",
      });
    }

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "menu_details_fetched_successfully",
      data: menu,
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

const updateMenu = async (req, res) => {
  const { id } = req.params;
  const {
    title,
    description,
    organization,
    status = "active",
    isOrderingEnabled,
    venue,
    startDate,
  } = req.body;

  if (
    !validateParams(req, res, {
      pathParams: ["id"],
      objectIdFields: ["id", "organization", "venue"],
      dateFields: {
        startDate: "YYYY-MM-DD",
      },
    })
  )
    return;

  let data = {
    title,
    description,
    organization,
    status,
    isOrderingEnabled,
    venue,
    startDate,
  };

  try {
    const updated = await menusService.updateMenu(id, data);

    if (!updated) {
      return sendResponse({
        res,
        statusCode: 404,
        translationKey: "menu_not_found",
      });
    }

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "menu_updated_successfully",
      data: updated,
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

const deleteMenu = async (req, res) => {
  const { id } = req.params;

  if (
    !validateParams(req, res, {
      pathParams: ["id"],
      objectIdFields: ["id"],
    })
  )
    return;

  try {
    const deleted = await menusService.deleteMenu(id);
    if (!deleted) {
      return sendResponse({
        res,
        statusCode: 404,
        translationKey: "menu_not_found",
      });
    }

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "menu_deleted_successfully",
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
const duplicateMenuAndItems = async (req, res) => {
  const { id: menu } = req.params;
  const { organization,name } = req.body;
  const timezone = req.user.timezone || "UTC";

  if (
    !validateParams(req, res, {
      rawData: ["organization"],
      pathParams: ["id"],
      objectIdFields: ["id", "organization"],
    })
  )
    return;
  try {
    const duplicatedMenu = await menusService.duplicateMenuAndItems(
      menu,
      organization,
      timezone,
      name  
    );
    if (!duplicatedMenu) {
      return sendResponse({
        res,
        statusCode: 404,
        translationKey: "menu_not_found",
      });
    }

    return sendResponse({
      res,
      statusCode: 201,
      translationKey: "menu_duplicated_successfully",
      data: duplicatedMenu,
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
const getMenuNamesByCompanyOrganizer = async (req, res) => {
  const { companyOrganizer } = req.params;

  try {
    //validate companyOrganizer
    if (
      !validateParams(req, res, {
        objectIdFields: ["companyOrganizer"],
      })
    )
      return;

    const menuNames =
      await menusService.getMenuNamesByCompanyOrganizer(companyOrganizer);
    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "menus_fetched_successfully",
      data: menuNames,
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
  createMenu,
  getMenus,
  updateMenu,
  deleteMenu,
  getMenuDetails,
  duplicateMenuAndItems,
  getMenuNamesByCompanyOrganizer,
};
