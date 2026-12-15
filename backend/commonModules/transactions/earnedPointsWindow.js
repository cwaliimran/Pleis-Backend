const mongoose = require("mongoose");

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Points earned in the last 12 months that decide the member's level (club
 * tier or global status level), net of refunds: what a refund took back
 * (`adjustment` rows, written only by refunds) comes off the record it was
 * earned on. An adjustment is matched to its record, not to the window, so a
 * refund never lowers the total twice once the earn row has left the window,
 * and a record never counts below zero.
 *
 * @param {object} p
 * @param {string|ObjectId} p.userId
 * @param {"companyLoyalty"|"globalWallet"} p.walletType
 * @param {string|ObjectId} [p.companyOrganizer]  club wallet only
 */
async function netEarnedPointsLast12Months({ userId, walletType, companyOrganizer = null, session = null, now = Date.now() }) {
  const { UnifiedWalletTransactions } = require("@UnifiedWalletTransactionsModel");
  const since = new Date(now - YEAR_MS);
  const match = {
    user: new mongoose.Types.ObjectId(String(userId)),
    walletType,
    ...(walletType === "companyLoyalty" ? { companyOrganizer: new mongoose.Types.ObjectId(String(companyOrganizer)) } : {}),
    $or: [{ type: "earn", createdAt: { $gte: since } }, { type: "adjustment" }],
  };
  const rows = await UnifiedWalletTransactions.aggregate([
    { $match: match },
    {
      $group: {
        _id: { domainType: "$domainType", entityId: "$entityId" },
        earned: { $sum: { $cond: [{ $eq: ["$type", "earn"] }, "$points.total", 0] } },
        reversed: { $sum: { $cond: [{ $eq: ["$type", "adjustment"] }, "$points.total", 0] } },
      },
    },
    // A record earned outside the window (earned 0) contributes nothing, whatever its refunds.
    { $project: { net: { $cond: [{ $gt: ["$earned", 0] }, { $max: [0, { $add: ["$earned", "$reversed"] }] }, 0] } } },
    { $group: { _id: null, total: { $sum: "$net" } } },
  ]).session(session);
  return rows.length ? Number(rows[0].total || 0) : 0;
}

module.exports = { netEarnedPointsLast12Months };
