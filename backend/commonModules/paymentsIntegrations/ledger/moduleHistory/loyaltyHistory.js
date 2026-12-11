/**
 * Loyalty history page (Requirement Set v13.8 #2, #58): every point movement,
 * local (company club) and global, one row per wallet entry.
 *
 * Source: UnifiedWalletTransactions. A purchase that earns in both scopes
 * writes two entries with the same batchId (the paired entry). The page's
 * entry and source types (Logging Schema v11.2, loyalty_log) are derived from
 * the stored type and domainType:
 *
 *   redeem                          → spend / reward_redemption
 *   adjustment on a purchase        → reversal / order_cancelled (refund)
 *   adjustment, anything else       → manual_adjustment / bonus_correction
 *   earn, admin gift                → manual_adjustment / manual_gift
 *   earn, challenge/streak/badge…   → earn / challenge | streak | badge | referral
 *   earn, anything else             → earn / purchase
 *
 * Superadmin sees every entry; an organizer sees the entries of their company
 * club and the global entries earned at their organizations.
 */
const mongoose = require("mongoose");
const PaymentLedgerEntry = require("../PaymentLedgerEntry.model");
const c = require("./common");

const { UnifiedWalletTransactions } = require("@UnifiedWalletTransactionsModel");
// Models read by the rows (registered here too, for scripts that load this file alone).
require("@ClubMembersModel");
require("@UserGlobalWalletModel");
require("@TiersModel");
require("@GlobalStatusLevelsModel");
require("@LoyaltyRewardsOrdersModel");
require("@GlobalRewardsOrdersModel");

const PURCHASE_DOMAINS = [
  "menuorders",
  "ticketingorders",
  "ticketingbookings",
  "userreservations",
  "applypointsbystaffs",
  "promotionorders",
  "globalpromotionorders",
  "event",
  "menuItem",
  "promotion",
];
const CHALLENGE_DOMAINS = ["loyaltychallengesorders", "globalchallengeorders", "challenge"];
const BADGE_DOMAINS = ["userglobalbadges", "badge"];
const GIFT_DOMAINS = ["gift", "admin"];
const PROMOTION_DOMAINS = ["promotionorders", "globalpromotionorders", "promotion"];
const REWARD_DOMAINS = ["loyaltyrewardsorders", "globalrewardsorders"];

const DOMAIN_LABEL = {
  menuorders: "Order",
  ticketingorders: "Tickets",
  ticketingbookings: "Ticket transfer",
  userreservations: "Reservation",
  applypointsbystaffs: "Applied by staff",
  promotionorders: "Promotion",
  globalpromotionorders: "Global promotion",
  loyaltyrewardsorders: "Reward",
  globalrewardsorders: "Global reward",
  loyaltychallengesorders: "Challenge",
  globalchallengeorders: "Global challenge",
  userstreaks: "Streak",
  userglobalbadges: "Badge",
  gift: "Gift",
  admin: "Admin",
};

const SCOPE_OF = { companyLoyalty: "local", globalWallet: "global" };
const WALLET_OF = { local: "companyLoyalty", global: "globalWallet" };

const isPurchase = { $in: ["$domainType", PURCHASE_DOMAINS] };
const typeIs = (t) => ({ $eq: ["$type", t] });

/** Entry type and source type of a wallet entry, in Mongo (see the header). */
const CLASSIFY = {
  $set: {
    _entryType: {
      $switch: {
        branches: [
          { case: typeIs("redeem"), then: "spend" },
          { case: { $and: [typeIs("adjustment"), isPurchase] }, then: "reversal" },
          { case: typeIs("adjustment"), then: "manual_adjustment" },
          { case: { $in: ["$domainType", GIFT_DOMAINS] }, then: "manual_adjustment" },
        ],
        default: "earn",
      },
    },
    _sourceType: {
      $switch: {
        branches: [
          { case: typeIs("redeem"), then: "reward_redemption" },
          { case: { $and: [typeIs("adjustment"), isPurchase] }, then: "order_cancelled" },
          { case: typeIs("adjustment"), then: "bonus_correction" },
          { case: { $in: ["$domainType", CHALLENGE_DOMAINS] }, then: "challenge" },
          { case: { $eq: ["$domainType", "userstreaks"] }, then: "streak" },
          { case: { $in: ["$domainType", BADGE_DOMAINS] }, then: "badge" },
          { case: { $eq: ["$domainType", "referral"] }, then: "referral" },
          { case: { $in: ["$domainType", GIFT_DOMAINS] }, then: "manual_gift" },
          { case: { $eq: ["$domainType", "system"] }, then: "bonus_correction" },
        ],
        default: "purchase",
      },
    },
    // Base points belong to an earning; other entries have none.
    _basePoints: { $cond: [typeIs("earn"), { $ifNull: ["$points.base", "$points.total"] }, null] },
  },
};

const oid = (v) => (c.ObjectId.isValid(String(v)) ? new c.ObjectId(String(v)) : null);
const oids = (list) => list.map(oid).filter(Boolean);

/* ------------------------------------------------------------------- scope */

/**
 * The entries the caller may see: null for everything (superadmin with no
 * company picked). A company covers its organizations and its club-wide
 * entries; once organizations are picked, only theirs.
 */
function visibilityClause(scope) {
  const company = oid(scope.companyOrganizer);
  if (scope.isSuperAdmin && !company && !scope.organizations) return null;
  const or = [];
  // A manager sees their organizations only; the organizer the whole club too.
  if (company && !scope.isManager && !scope.organizationsNarrowed) or.push({ companyOrganizer: company });
  const orgs = oids((scope.organizations || []).map(String));
  if (orgs.length) or.push({ organization: { $in: orgs } });
  return or.length ? { $or: or } : { _id: { $exists: false } };
}

/* ----------------------------------------------------------------- filters */

async function searchClause(search) {
  if (!c.hasText(search)) return null;
  const q = String(search).trim();
  const r = c.rx(q);
  const RewardsOrders = mongoose.model("LoyaltyRewardsOrders");
  const GlobalRewardsOrders = mongoose.model("GlobalRewardsOrders");
  const [users, ledger, rewards, globalRewards] = await Promise.all([
    c.userIdsMatching(q),
    PaymentLedgerEntry.find({ $or: [{ providerTransactionId: r }, { confirmationNumber: r }] }).select("orderId").limit(2000).lean(),
    RewardsOrders.find({ $or: [{ bookingId: r }, { "snapshot.title": r }] }).select("_id").limit(2000).lean(),
    GlobalRewardsOrders.find({ $or: [{ bookingId: r }, { "snapshot.title": r }] }).select("_id").limit(2000).lean(),
  ]);
  const entityIds = [...ledger.map((l) => l.orderId), ...rewards.map((x) => x._id), ...globalRewards.map((x) => x._id)].filter(Boolean);
  return {
    $or: [
      { description: r },
      { publicId: r },
      ...(users.length ? [{ user: { $in: users } }] : []),
      ...(entityIds.length ? [{ entityId: { $in: c.idsIn(entityIds.map(String)) } }] : []),
      ...(c.ObjectId.isValid(q) ? [{ _id: new c.ObjectId(q) }, { entityId: { $in: c.idForms(q) } }] : []),
    ],
  };
}

async function compile(scope, query) {
  const f = c.parseFilters(query.filters);
  const stored = [visibilityClause(scope), c.dateClause("createdAt", query)];

  const scopes = c.asArray(f.loyaltyScope).map((s) => WALLET_OF[s]).filter(Boolean);
  if (scopes.length) stored.push({ walletType: { $in: scopes } });

  const companies = scope.isSuperAdmin ? oids(c.asArray(f.company)) : [];
  if (companies.length) stored.push({ companyOrganizer: { $in: companies } });
  const organizations = oids(c.asArray(f.organization));
  if (organizations.length) stored.push({ organization: { $in: organizations } });

  stored.push(c.rangeExpr("$points.total", f.pointsChange));
  stored.push(c.rangeExpr("$closingBalance", f.balanceAfter));
  stored.push(await searchClause(query.search));

  const computed = [];
  const entryTypes = c.asArray(f.entryType);
  if (entryTypes.length) computed.push({ _entryType: { $in: entryTypes } });
  const sourceTypes = c.asArray(f.sourceType);
  if (sourceTypes.length) computed.push({ _sourceType: { $in: sourceTypes } });
  computed.push(c.rangeExpr("$_basePoints", f.basePoints));

  return {
    stages: [...c.matchStage(stored), CLASSIFY, ...c.matchStage(computed)],
    sort: { createdAt: -1, _id: -1 },
    residual: null,
  };
}

/* -------------------------------------------------------------------- rows */

const signed = (n) => `${n > 0 ? "+" : ""}${Number(n || 0).toLocaleString("en-US")}`;

async function loadContext(entries) {
  const ids = (key) => [...new Set(entries.map((e) => e[key]).filter(Boolean).map(String))];
  const userIds = ids("user");
  const companyIds = ids("companyOrganizer");
  const entityIds = ids("entityId");
  const rewardIds = [...new Set(entries.filter((e) => REWARD_DOMAINS.includes(e.domainType)).map((e) => String(e.entityId)).filter(Boolean))];

  const User = mongoose.model("User");
  const ClubMembers = mongoose.model("ClubMembers");
  const UserGlobalWallet = mongoose.model("UserGlobalWallet");
  const RewardsOrders = mongoose.model("LoyaltyRewardsOrders");
  const GlobalRewardsOrders = mongoose.model("GlobalRewardsOrders");

  const [users, companies, orgs, members, wallets, ledger, paired, rewards, globalRewards] = await Promise.all([
    User.find({ _id: { $in: userIds } }).select("firstName lastName username email").lean(),
    User.find({ _id: { $in: companyIds } }).select("companyDetails.name companyDetails.loyaltySettings.title firstName lastName").lean(),
    c.loadOrganizations(ids("organization")),
    ClubMembers.find({ user: { $in: userIds }, companyOrganizer: { $in: companyIds } }).select("user companyOrganizer level").lean(),
    UserGlobalWallet.find({ user: { $in: userIds } }).select("user global.level").lean(),
    entityIds.length
      ? PaymentLedgerEntry.find({ orderId: { $in: oids(entityIds) }, transactionType: /_purchase$/ })
          .select("orderId providerTransactionId confirmationNumber")
          .lean()
      : [],
    UnifiedWalletTransactions.find({ batchId: { $in: ids("batchId") }, _id: { $nin: entries.map((e) => e._id) } })
      .select("batchId walletType points.total")
      .lean(),
    rewardIds.length ? RewardsOrders.find({ _id: { $in: oids(rewardIds) } }).lean() : [],
    rewardIds.length ? GlobalRewardsOrders.find({ _id: { $in: oids(rewardIds) } }).lean() : [],
  ]);

  // Tier titles: local club tier and global status of each user, as they are now.
  const tierIds = members.map((m) => m.level).filter(Boolean);
  const levelIds = wallets.map((w) => w.global?.level).filter(Boolean);
  const [tiers, levels] = await Promise.all([
    tierIds.length ? mongoose.model("Tiers").find({ _id: { $in: tierIds } }).select("title").lean() : [],
    levelIds.length ? mongoose.model("GlobalStatusLevels").find({ _id: { $in: levelIds } }).select("title").lean() : [],
  ]);
  const tierTitle = new Map(tiers.map((t) => [String(t._id), t.title]));
  const levelTitle = new Map(levels.map((l) => [String(l._id), l.title]));

  const allPaired = [...entries, ...paired];
  const byBatch = new Map();
  allPaired.forEach((e) => {
    const list = byBatch.get(e.batchId) || [];
    list.push(e);
    byBatch.set(e.batchId, list);
  });

  const collectors = [...rewards, ...globalRewards].map((r) => r.redeemedBy).filter(Boolean);
  const collectorUsers = collectors.length ? await User.find({ _id: { $in: collectors } }).select("firstName lastName username email").lean() : [];

  return {
    users: new Map(users.map((u) => [String(u._id), u])),
    companies: new Map(companies.map((u) => [String(u._id), u])),
    orgs,
    localTier: new Map(members.map((m) => [`${m.user}:${m.companyOrganizer}`, tierTitle.get(String(m.level))])),
    globalStatus: new Map(wallets.map((w) => [String(w.user), levelTitle.get(String(w.global?.level))])),
    transactionOf: new Map(ledger.map((l) => [String(l.orderId), l.providerTransactionId || l.confirmationNumber || String(l._id)])),
    byBatch,
    rewards: new Map([...rewards, ...globalRewards].map((r) => [String(r._id), r])),
    collectors: new Map(collectorUsers.map((u) => [String(u._id), c.fullName(u)])),
  };
}

function rewardOf(entry, ctx) {
  const order = ctx.rewards.get(String(entry.entityId));
  if (!order) return null;
  const snap = order.snapshot || {};
  const fromChallenge = ["loyaltychallengesorders", "globalchallengeorders"].includes(order.sourceType);
  const thirdParty = Boolean(snap.thirdParty || snap.thirdPartyId || /third/i.test(String(snap.rewardType || "")));
  const collected = order.status === "completed";
  return {
    label: snap.title || entry.description || "Reward",
    kind: thirdParty ? "third_party" : "internal",
    source: fromChallenge ? "challenge" : "points_redemption",
    qrIssued: Boolean(order.bookingId),
    collection: collected ? "collected" : "uncollected",
    collectedBy: collected ? ctx.collectors.get(String(order.redeemedBy)) || undefined : undefined,
    collectedVia: undefined,
  };
}

function buildRow(e, ctx) {
  const scope = SCOPE_OF[e.walletType] || "global";
  const user = ctx.users.get(String(e.user));
  const company = ctx.companies.get(String(e.companyOrganizer));
  const org = e.organization ? ctx.orgs.get(String(e.organization)) : null;
  const total = Number(e.points?.total || 0);
  const isEarn = e._entryType === "earn";
  const base = e._basePoints ?? 0;
  const promotionDelta = isEarn ? total - base : 0;
  const transactionId = PURCHASE_DOMAINS.includes(e.domainType) ? ctx.transactionOf.get(String(e.entityId)) || null : null;
  const pair = (ctx.byBatch.get(e.batchId) || []).find((x) => String(x._id) !== String(e._id) && x.walletType !== e.walletType);
  const pairScope = pair ? SCOPE_OF[pair.walletType] : null;
  const tier = scope === "local" ? ctx.localTier.get(`${e.user}:${e.companyOrganizer}`) : ctx.globalStatus.get(String(e.user));
  const label = DOMAIN_LABEL[e.domainType] || e.domainType;
  const description = e.description || label;
  const multiplier = Number(e.points?.multiplier || 1);
  const bonus = Number(e.points?.bonusPoints || 0);
  const pointsNote = [multiplier !== 1 ? `×${multiplier}` : null, bonus ? `${signed(bonus)} bonus` : null].filter(Boolean).join(" · ") || undefined;
  const reward = rewardOf(e, ctx);

  return {
    id: String(e._id),
    transactionId,
    scope,
    clubName: scope === "local" ? company?.companyDetails?.loyaltySettings?.title || company?.companyDetails?.name || undefined : undefined,
    userName: c.fullName(user) || "Deleted user",
    userClubTier: tier || "",
    company: company?.companyDetails?.name || c.fullName(company) || undefined,
    organization: org?.name,
    venue: org?.venue,
    entryType: e._entryType,
    sourceType: e._sourceType,
    earningMode: pair ? "seeded_by_local" : "direct",
    sourceNote: [label, org?.name].filter(Boolean).join(" · "),
    description,
    points: total,
    pointsNote,
    balanceAfter: Number(e.closingBalance || 0),
    reward,
    timestamp: c.zagrebShort(e.createdAt) || "",
    hasTransaction: Boolean(transactionId),
    hasPairedEntry: Boolean(pair),
    basePoints: base,
    hasPromotion: promotionDelta !== 0 || PROMOTION_DOMAINS.includes(e.domainType),
    promotionDelta,
    capApplied: false,
    detail: {
      entry: {
        type: e._entryType,
        source: e._sourceType,
        description,
        pairedEntryNote: pair ? `${pairScope === "local" ? "Local" : "Global"} entry ${signed(pair.points?.total)}` : "None",
        transactionId,
      },
      pointMath: {
        basePoints: base,
        promotionDelta,
        totalChange: total,
        balanceAfter: Number(e.closingBalance || 0),
        tierStatusAtTime: tier || "—",
      },
      reward,
      rewardEmptyNote: "No reward on this entry.",
    },
  };
}

async function build(entries) {
  const ctx = await loadContext(entries);
  return entries.map((e) => [buildRow(e, ctx)]);
}

async function source(scope, query) {
  return { Model: UnifiedWalletTransactions, project: null, query, build, ...(await compile(scope, query)) };
}

/* ------------------------------------------------------------------ facets */

async function facets(scope) {
  const match = visibilityClause(scope) || {};
  const [orgIds, companyIds] = await Promise.all([
    UnifiedWalletTransactions.distinct("organization", match),
    scope.isSuperAdmin ? UnifiedWalletTransactions.distinct("companyOrganizer", match) : [],
  ]);
  const scoped = await c.scopeFacets(scope, orgIds.filter(Boolean));
  const out = { organization: scoped.organization };
  if (scope.isSuperAdmin) {
    const companies = await mongoose
      .model("User")
      .find({ _id: { $in: companyIds.filter(Boolean) } })
      .select("companyDetails.name firstName lastName")
      .lean();
    out.company = companies
      .map((u) => ({ value: String(u._id), label: u.companyDetails?.name || c.fullName(u) || String(u._id) }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }
  return out;
}

async function list(scope, query = {}) {
  const { rows, meta } = await c.pageOfRecords(await source(scope, query));
  return { rows, meta, facets: String(query.facets || "") === "1" ? await facets(scope) : undefined };
}

async function exportCsv(scope, query = {}) {
  const rows = await c.allRows(await source(scope, query));
  return c.toCsv(rows, [
    ["Timestamp", (r) => r.timestamp],
    ["Scope", (r) => r.scope],
    ["Club", (r) => r.clubName || ""],
    ...(scope.isSuperAdmin ? [["Company", (r) => r.company || ""]] : []),
    ["Organization", (r) => r.organization || ""],
    ["User", (r) => r.userName],
    ["Tier", (r) => r.userClubTier],
    ["Entry type", (r) => r.entryType],
    ["Source type", (r) => r.sourceType],
    ["Description", (r) => r.description],
    ["Transaction ID", (r) => r.transactionId || ""],
    ["Base points", (r) => r.basePoints],
    ["Points change", (r) => r.points],
    ["Balance after", (r) => r.balanceAfter],
    ["Reward", (r) => r.reward?.label || ""],
    ["Reward collection", (r) => r.reward?.collection || ""],
  ]);
}

module.exports = { list, exportCsv, facets, _test: { compile, buildRow } };
