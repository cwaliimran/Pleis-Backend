/**
 * Who may read which transactions (Requirement Set #8; Filters v5 §2.2, §2.5).
 *
 *   Super admin  every company; may narrow by Company (companyOrganizer) and
 *                organizations. Sees the superadmin-only figures.
 *   Organizer    their own company only; a Company parameter is ignored and
 *                organizations are intersected with their own.
 *   Manager      the organizations they are assigned to (the auth middleware
 *                maps a manager onto their organizer and sets originalUserId).
 *   Anyone else  (guest app users, staff) is refused.
 */
const { resolveAnalyticsScope, toIdList } = require("../../../../helperUtils/analyticsScope");

async function resolveTransactionScope(req) {
  const userType = req.user?.userType;
  if (userType !== "admin" && userType !== "organizer") {
    const err = new Error("forbidden");
    err.statusCode = 403;
    throw err;
  }
  const isSuperAdmin = userType === "admin";
  const requestedOrganizations = req.query?.organizations || req.query?.organization;

  // The resolver reads companyOrganizer / organizations from the query; an
  // organizer's company is always their own, whatever the query says.
  const scope = await resolveAnalyticsScope({
    user: req.user,
    query: {
      companyOrganizer: isSuperAdmin ? req.query?.companyOrganizer || req.query?.company : undefined,
      organizations: requestedOrganizations,
    },
  });

  return {
    isSuperAdmin,
    isManager: Boolean(req.user?.originalUserId),
    companyOrganizer: scope.companyOrganizer,
    organizations: scope.organizations,
    // True when the caller picked organizations: the company's own
    // subscription payments (no organization) then stay out of the list.
    organizationsNarrowed: toIdList(requestedOrganizations).length > 0,
  };
}

module.exports = { resolveTransactionScope };
