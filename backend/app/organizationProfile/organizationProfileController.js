const {
  sendResponse,
  validateParams,
  parsePaginationParams,
} = require("../../helperUtils/responseUtil");
const { getOrganizationProfile, getNearbyOrganizationsService, joinOrgLoyaltyClub, getForYouOrganizationsForHomeService, getTrendingOrganizationsForHomeService } = require("./organizationProfileService");


const getOrganizationProfileData = async (req, res) => {

  const { _id } = req.user;

  try {
    if (!validateParams(req, res, {
      objectIdFields: ["organizationId"]
    })) return;

    var organizationId = req.params.organizationId;

    let { timezone, location } = req.user;
    let { filter } = req.query;

    let status = true;
    let result = {};
    ({ status, result } = await getOrganizationProfile({ organizationId, timezone, userLocation: location, userId: _id, filter }));

    if (status === false) {
      return sendResponse({
        res,
        statusCode: 500,
        translationKey: "internal_server_error",
        error: result,
      });
    }



    // #18 / #88 module gating: tell the app which modules this venue's Company has.
    if (result?.data) {
      const { getActiveModules } = require("../../commonModules/subscriptions/company/moduleAccess");
      const creator = result.data.orgProfileInfo?.creator;
      const activeModules = await getActiveModules(creator?._id || creator);
      result.data.activeModules = activeModules;
      if (!activeModules.includes("reservations") && Array.isArray(result.data.reservations)) result.data.reservations = [];
    }

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "data_fetched_successfully",
      data: result.data,
      meta: result.meta,
    });
  } catch (error) {
    return sendResponse({
      res,
      statusCode: 500,
      translationKey: error.message,
      error: error,
    });
  }
};

const getNearbyOrganizationsByLocation = async (req, res) => {
  try {
    const { latitude, longitude, radiusKm = 50 } = req.query;
    let { timezone, location: userLocation } = req.user;

    // Prefer query lat/lng (same pattern as for-you / home); else saved user location
    if (latitude !== undefined && longitude !== undefined) {
      const lat = parseFloat(latitude);
      const lng = parseFloat(longitude);
      if (Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0)) {
        userLocation = {
          type: "Point",
          coordinates: [lng, lat],
        };
      }
    }

    if (!userLocation || !userLocation.coordinates || userLocation.coordinates.length !== 2) {
      return sendResponse({
        res,
        statusCode: 400,
        translationKey: "user_location_not_provided",
      });
    }

    let { page, limit, skip } = parsePaginationParams(req);
    let { category } = req.body;

    const { organizations } = await getNearbyOrganizationsService({
      category,
      userLocation: { type: "Point", coordinates: userLocation.coordinates },
      radiusKm: radiusKm || 50,
      timezone,
      page,
      limit,
      skip,
      userId: req.user._id
    });

    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "nearby_organizations_fetched_successfully",
      data: organizations,
      // meta,
    });
  } catch (error) {
    return sendResponse({
      res,
      statusCode: 500,
      translationKey: "internal_server_error",
      error,
    });
  }
};

const getForYouOrganizations = async (req, res) => {
  try {
    const { latitude = 0, longitude = 0, radiusKm = 50, } = req.query;

    let { location: userLocation, timezone, _id: userId } = req.user;

    if (latitude && longitude) {
      userLocation = {
        type: "Point",
        coordinates: [parseFloat(longitude), parseFloat(latitude)],
      };
    }

    let { page, limit, skip } = parsePaginationParams(req);
    let { category } = req.body;


    const { organizations } = await getForYouOrganizationsForHomeService({
      category,
      userLocation,
      radiusKm: radiusKm || 1,
      timezone,
      page,
      limit,
      skip,
      userId
    });


    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "for_you_organizations_fetched_successfully",
      data: organizations,
      // meta,
    });
  } catch (error) {
    return sendResponse({
      res,
      statusCode: 500,
      translationKey: "internal_server_error",
      error,
    });
  }
};


const getTrendingOrganizationsForHome = async (req, res) => {
  try {
    const { latitude = 0, longitude = 0, radiusKm = 50, } = req.query;

    let { location: userLocation, timezone, _id: userId } = req.user;

    if (latitude && longitude) {
      userLocation = {
        type: "Point",
        coordinates: [parseFloat(longitude), parseFloat(latitude)],
      };
    }

    let { page, limit, skip } = parsePaginationParams(req);
    let { category } = req.body;
    const { organizations } = await getTrendingOrganizationsForHomeService({
      category,
      userLocation,
      radiusKm,
      timezone,
      page,
      limit,
      skip,
      userId
    });
    return sendResponse({
      res,
      statusCode: 200,
      translationKey: "trending_organizations_fetched_successfully",
      data: organizations,
      // meta,
    });
  } catch (error) {
    return sendResponse({
      res,
      statusCode: 500,
      translationKey: "internal_server_error",
      error,
    });
  }
}

module.exports = {
  getOrganizationProfileData,
  getNearbyOrganizationsByLocation,
  getForYouOrganizations,
  getTrendingOrganizationsForHome
};
