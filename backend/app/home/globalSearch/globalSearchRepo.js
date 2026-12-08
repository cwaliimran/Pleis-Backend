const Organizations = require("@OrganizationModel");
const Tags = require("@TagsModel");
const Venues = require("@VenuesModel");

const { generateMeta } = require("@utils/responseUtil");
const mongoose = require("mongoose");
const { User } = require("@UserModel");
const { getNearbyEventsWithAdvanceFilters } = require("../../events/eventService");

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

//
// EVENTS
//
async function searchEvents(ctx) {
  const { events, meta } = await getNearbyEventsWithAdvanceFilters(ctx);
  return { data: events, meta };
}

/**
 * Active org IDs with an active venue whose title matches keyword.
 * Indexed on { status, title } — used inside $geoNear.query so keyword
 * filtering happens before distance sort (avoids per-org $lookup).
 */
async function findActiveOrgIdsByVenueTitle(keywordRegex) {
  if (!keywordRegex) return [];

  const orgIds = await Venues.distinct("organization", {
    status: "active",
    organization: { $ne: null },
    title: keywordRegex,
  });

  return orgIds.filter(Boolean);
}

/** Optional venueType filter — light $lookup after geo/keyword filter. */
function buildVenueTypeStages(venueTypeObjectIds) {
  if (!venueTypeObjectIds.length) return [];

  return [
    {
      $lookup: {
        from: "venues",
        let: { orgId: "$_id" },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ["$organization", "$$orgId"] },
              status: "active",
              venueType: { $in: venueTypeObjectIds },
            },
          },
          { $limit: 1 },
          { $project: { _id: 1 } },
        ],
        as: "matchedVenues",
      },
    },
    {
      $match: {
        $expr: { $gt: [{ $size: "$matchedVenues" }, 0] },
      },
    },
    { $project: { matchedVenues: 0 } },
  ];
}

//
// ORGANIZATIONS — org name OR active venue title (early $geoNear filter)
//
async function searchOrganizations(ctx) {
  const {
    keyword,
    page,
    limit,
    latitude,
    longitude,
    sort,
    advanceFilters = {},
    timezone,
  } = ctx;
  const {
    categories = [],
    tags = [],
    genre = [],
    venueTypes = [],
    distanceFrom = 0,
    distanceTo = 0,
  } = advanceFilters;

  const skip = (page - 1) * limit;

  const filter = { status: "active" };
  filter.location = {
    $exists: true,
    $ne: null
  };


  const toObjectIds = (arr) =>
    arr
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));

  const categoryObjectIds = toObjectIds(categories);
  // The app sends the selected tags as advanceFilters.genre (tag ids).
  const tagObjectIds = toObjectIds(genre);
  const venueTypeObjectIds = toObjectIds(venueTypes);

  const kw = typeof keyword === "string" ? keyword.trim() : "";
  const keywordRegex = kw
    ? { $regex: escapeRegex(kw), $options: "i" }
    : null;

  //
  // TEXT SEARCH: org name OR orgs linked to matching active venues
  // (venue IDs resolved up front so $geoNear can filter early)
  //
  if (keywordRegex) {
    const venueMatchedOrgIds = await findActiveOrgIdsByVenueTitle(keywordRegex);

    if (venueMatchedOrgIds.length) {
      filter.$or = [
        { "basicInfo.name": keywordRegex },
        { _id: { $in: venueMatchedOrgIds } },
      ];
    } else {
      filter["basicInfo.name"] = keywordRegex;
    }
  }

  //
  // CATEGORY FILTER
  //
  if (categoryObjectIds.length)
    filter["otherInfo.categories"] = { $in: categoryObjectIds };

  //
  // TAG FILTER — the organization must carry every selected tag
  //
  if (tagObjectIds.length)
    filter["otherInfo.tags"] = { $all: tagObjectIds };

  // Only apply maxDistance when the client sets advanceFilters.distanceTo.
  // Do NOT default to radiusKm — keyword search (org name / venue title) is global;
  // geoNear still ranks by distance. A 50km cap was hiding valid far matches
  // and those empty payloads were then L1/Redis cached.
  const distanceToMeters = distanceTo * 1000;
  const distanceFromMeters = distanceFrom * 1000;

  //
  // GEO STAGE
  //
  const geoStage =
    latitude && longitude
      ? [
        {
          $geoNear: {
            near: { type: "Point", coordinates: [longitude, latitude] },
            key: "location",
            distanceField: "distance",
            spherical: true,
            query: filter,
            ...(distanceTo > 0 ? { maxDistance: distanceToMeters } : {}),
          }
        },
        ...(distanceFrom > 0
          ? [{ $match: { distance: { $gte: distanceFromMeters } } }]
          : [])
      ]
      : [{ $match: filter }];

  const venueTypeStages = buildVenueTypeStages(venueTypeObjectIds);

  //
  // MAIN PIPELINE
  //
  const pipeline = [
    ...geoStage,
    ...venueTypeStages,

    //
    // SORT + PAGINATION
    //
    { $sort: { createdAt: sort === "asc" ? 1 : -1 } },
    { $skip: skip },
    { $limit: limit },

    //
    // POPULATE CATEGORIES (still inside otherInfo)
    //
    {
      $lookup: {
        from: "categories",
        localField: "otherInfo.categories",
        foreignField: "_id",
        pipeline: [{ $project: { _id: 1, title: 1 } }],
        as: "populatedCategories"
      }
    },

    {
      $addFields: {
        "otherInfo.categories": "$populatedCategories",
        timezone: timezone || null
      }
    },

    { $project: { populatedCategories: 0 } },

    //
    // FINAL FIELDS ONLY
    //
    {
      $project: {
        _id: 1,

        "basicInfo.name": 1,
        "basicInfo.media": 1,

        "otherInfo.categories": 1,
        operatingHours: 1,

        location: 1,
        distance: 1,

      }
    }
  ];

  //
  // COUNT PIPELINE
  //
  const countPipeline = [
    ...geoStage,
    ...venueTypeStages,
    { $count: "total" }
  ];

  const [items, totalAgg] = await Promise.all([
    Organizations.aggregate(pipeline),
    Organizations.aggregate(countPipeline)
  ]);

  const totalCount = totalAgg?.[0]?.total || 0;

  return {
    data: items,
    meta: generateMeta(page, limit, totalCount)
  };
}


// LOYALTY CLUBS — SEARCH (with keyword + real meta count)
async function searchLoyaltyClubs(ctx) {
  const {
    page,
    limit,
    latitude,
    longitude,
    keyword,
    advanceFilters = {}
  } = ctx;

  const {
    categories = [],
    tags = [],
    distanceFrom = 0,
    distanceTo = 0
  } = advanceFilters;

  const skip = (page - 1) * limit;

  const geoEnabled =
    typeof latitude === "number" &&
    !isNaN(latitude) &&
    typeof longitude === "number" &&
    !isNaN(longitude);

  const toObjectIds = arr =>
    arr
      .filter(id => mongoose.Types.ObjectId.isValid(id))
      .map(id => new mongoose.Types.ObjectId(id));

  const categoryObjectIds = toObjectIds(categories);
  const tagObjectIds = toObjectIds(tags);

  //
  // BASE MATCH FOR COMPANY
  //
  // Only companies whose plan includes Loyalty are listed as clubs.
  const loyaltyCompanyIds = await require("../../../commonModules/subscriptions/company/moduleAccess").companyIdsWithModule("loyalty");
  const baseMatch = {
    _id: { $in: loyaltyCompanyIds },
    "accountState.status": "active",
    "accountState.userType": "organizer",
    "companyDetails.status": "active",
    "companyDetails.loyaltySettings.title": { $exists: true, $ne: "" },

    ...(keyword
      ? {
        "companyDetails.loyaltySettings.title": {
          $regex: keyword,
          $options: "i"
        }
      }
      : {})
  };

  //
  // BASE PIPELINE (shared)
  //
  const coreStages = [
    { $match: baseMatch },

    // Organizations under club
    {
      $lookup: {
        from: "organizations",
        localField: "_id",
        foreignField: "creator",
        as: "orgs",
        pipeline: [
          {
            $match: {
              status: "active",
              ...(categoryObjectIds.length
                ? { "otherInfo.categories": { $in: categoryObjectIds } }
                : {}),
              ...(tagObjectIds.length
                ? { "otherInfo.tags": { $in: tagObjectIds } }
                : {}),
              ...(keyword
                ? {
                  "basicInfo.name": {
                    $regex: keyword,
                    $options: "i"
                  }
                }
                : {})
            }
          }
        ]
      }
    },

    // must have at least one org
    {
      $addFields: {
        organizationsCount: { $size: "$orgs" }
      }
    },
    {
      $match: { organizationsCount: { $gt: 0 } }
    }
  ];

  //
  // GEO PIPELINE (optional)
  //
  const geoStages = [];

  if (geoEnabled) {
    geoStages.push(
      {
        $lookup: {
          from: "venues",
          let: { companyId: "$_id" },
          pipeline: [
            {
              $match: {
                status: "active",
                isPrimary: true
              }
            },
            {
              $lookup: {
                from: "organizations",
                localField: "organization",
                foreignField: "_id",
                as: "org",
                pipeline: [
                  {
                    $match: {
                      $expr: { $eq: ["$creator", "$$companyId"] }
                    }
                  }
                ]
              }
            },
            { $project: { location: 1 } }
          ],
          as: "venues"
        }
      },

      {
        $addFields: {
          venueLocation: { $first: "$venues.location" }
        }
      },

      {
        $addFields: {
          distance: {
            $cond: [
              { $ne: ["$venueLocation", null] },
              {
                $let: {
                  vars: {
                    lat1: { $arrayElemAt: ["$venueLocation.coordinates", 1] },
                    lon1: { $arrayElemAt: ["$venueLocation.coordinates", 0] },
                    lat2: latitude,
                    lon2: longitude
                  },
                  in: {
                    $multiply: [
                      6371000,
                      {
                        $acos: {
                          $add: [
                            {
                              $multiply: [
                                { $cos: { $degreesToRadians: "$$lat1" } },
                                { $cos: { $degreesToRadians: "$$lat2" } },
                                {
                                  $cos: {
                                    $degreesToRadians: {
                                      $subtract: ["$$lon2", "$$lon1"]
                                    }
                                  }
                                }
                              ]
                            },
                            {
                              $multiply: [
                                { $sin: { $degreesToRadians: "$$lat1" } },
                                { $sin: { $degreesToRadians: "$$lat2" } }
                              ]
                            }
                          ]
                        }
                      }
                    ]
                  }
                }
              },
              null
            ]
          }
        }
      },

      ...(distanceTo > 0
        ? [
          {
            $match: {
              $or: [
                { distance: null },
                { distance: { $lte: distanceTo * 1000 } }
              ]
            }
          }
        ]
        : []),

      ...(distanceFrom > 0
        ? [{ $match: { distance: { $gte: distanceFrom * 1000 } } }]
        : [])
    );
  }

  //
  // MAIN PIPELINE
  //
  const pipeline = [
    ...coreStages,
    ...geoStages,
    { $sort: { "companyDetails.loyaltySettings.title": 1 } },
    { $skip: skip },
    { $limit: limit },
    {
      $project: {
        _id: 1,
        companyDetails: {
          logo: 1,
          loyaltySettings: { title: 1 }
        },
        organizationsCount: 1,
        distance: geoEnabled ? 1 : null
      }
    }
  ];

  //
  // COUNT PIPELINE (NO SKIP/LIMIT)
  //
  const countPipeline = [
    ...coreStages,
    ...geoStages,
    { $count: "total" }
  ];

  const [data, totalAgg] = await Promise.all([
    User.aggregate(pipeline),
    User.aggregate(countPipeline)
  ]);

  const total = totalAgg?.[0]?.total || 0;

  return {
    data,
    meta: generateMeta(page, limit, total)
  };
}






module.exports = {
  searchEvents,
  searchOrganizations,
  searchLoyaltyClubs
};
