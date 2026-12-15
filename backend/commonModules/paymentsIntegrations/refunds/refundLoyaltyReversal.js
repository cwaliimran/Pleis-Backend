/**
 * Everything loyalty gave the guest for a purchase comes back when the
 * purchase is refunded. Points in proportion to the refunded part (decided
 * 2026-12-07); what was given per menu item follows the items an items refund
 * returns. The closing refund takes the rest.
 *
 *   1. Points earned on the purchase (club wallet and global wallet).
 *   2. Bonus points of the menu item promotions it earned, for the items
 *      returned; on the closing refund the promotion order is cancelled, so
 *      its claim limit frees up.
 *   3. Progress it added to club and global challenges, only as far as what
 *      is left of the purchase no longer covers what counted. A member's
 *      cycles of one challenge are one line of progress, taken off the newest
 *      cycle first: a newer cycle fills the gap in an older completion; only
 *      when the newer cycles are empty is the completion reopened and its
 *      reward taken back: reward points, a reward not redeemed yet, a special
 *      ticket not used yet.
 *   4. The level (club tier, global status level) the purchase got the member
 *      to, when the remaining points no longer reach it.
 *
 * Each step runs in its own Mongo transaction together with the record that
 * shows it was done (the wallet adjustment, contribution.reversed, the
 * reopened challenge order), so running this again never takes anything
 * twice. Both refund paths call it: the v1.9 engine (refundSideEffects.js)
 * and the v1.4 menu order refund (orderRefundService.js).
 *
 * What cannot come back is returned as `short` for operations: points the
 * guest already spent (balances never go below zero), a reward already
 * redeemed, a ticket already used.
 *
 * Purchases from before 2026-12-15 have no record of the challenges and
 * promotions they fed: only their points come back.
 */
const mongoose = require("mongoose");

const oid = (id) => new mongoose.Types.ObjectId(String(id));
const sameId = (a, b) => a != null && b != null && String(a) === String(b);
const idMatch = (id) => ({ $in: [oid(id), String(id)] }); // entityId is Mixed

/** What to take back now: the closing refund takes everything left. */
function portion({ total, left, share, closes }) {
  if (!(left > 0)) return 0;
  if (closes) return left;
  return Math.max(0, Math.min(left, Math.round(Number(total || 0) * Number(share || 0))));
}

async function inTransaction(fn) {
  const session = await mongoose.startSession();
  try {
    let out;
    await session.withTransaction(async () => {
      out = await fn(session);
    });
    return out;
  } finally {
    session.endSession();
  }
}

/* ---------------------------------------------------------------- points */

/**
 * Points earned (`earn`) and already taken back (`adjustment`, refunds only)
 * per wallet for one record (a purchase, promotion order or challenge order).
 */
async function pointsLedger({ domainType, entityId, session = null }) {
  const { UnifiedWalletTransactions } = require("@UnifiedWalletTransactionsModel");
  const rows = await UnifiedWalletTransactions.aggregate([
    { $match: { domainType, entityId: idMatch(entityId), type: { $in: ["earn", "adjustment"] } } },
    {
      $group: {
        _id: { wallet: "$walletType", type: "$type" },
        total: { $sum: "$points.total" },
        user: { $first: "$user" },
        companyOrganizer: { $first: "$companyOrganizer" },
        organization: { $first: "$organization" },
      },
    },
  ]).session(session);
  const wallets = {};
  for (const row of rows) {
    const w = (wallets[row._id.wallet] ||= { earned: 0, reversed: 0 });
    if (row._id.type === "earn") {
      w.earned += Number(row.total || 0);
      w.user = row.user;
      w.companyOrganizer = row.companyOrganizer;
      w.organization = row.organization;
    } else {
      w.reversed += -Number(row.total || 0);
    }
  }
  return wallets;
}

async function walletBalance({ wallet, user, companyOrganizer, session }) {
  if (wallet === "companyLoyalty") {
    const member = await mongoose
      .model("ClubMembers")
      .findOne({ user, companyOrganizer, status: "active" })
      .select("points")
      .session(session)
      .lean();
    return Number(member?.points || 0);
  }
  const doc = await mongoose.model("UserGlobalWallet").findOne({ user }).select("global.points").session(session).lean();
  return Number(doc?.global?.points || 0);
}

/** Lifetime points set the member's level and "points earned": they come down too, never below zero. */
async function lowerLifetimePoints({ wallet, userId, companyOrganizer, points, session = null }) {
  const lowered = (field) => ({ $max: [0, { $subtract: [{ $ifNull: [field, 0] }, points] }] });
  if (wallet === "companyLoyalty") {
    await mongoose
      .model("ClubMembers")
      .updateOne({ user: userId, companyOrganizer }, [{ $set: { lifetimePoints: lowered("$lifetimePoints") } }], { session });
  } else {
    await mongoose
      .model("UserGlobalWallet")
      .updateOne({ user: userId }, [{ $set: { "global.lifetimePoints": lowered("$global.lifetimePoints") } }], { session });
  }
}

/**
 * Takes up to `points` of what one record earned off one wallet, inside
 * `session`. Re-reads the record's ledger first, so a retry never takes twice.
 */
async function takePoints({ wallet, domainType, entityId, points, description, session }) {
  const fresh = (await pointsLedger({ domainType, entityId, session }))[wallet];
  if (!fresh) return { reversed: 0 };
  const wanted = Math.min(points, fresh.earned - fresh.reversed);
  if (wanted <= 0) return { reversed: 0 };
  const { user, companyOrganizer, organization } = fresh;
  const balance = await walletBalance({ wallet, user, companyOrganizer, session });
  const amount = Math.min(wanted, Math.max(0, balance));
  if (amount <= 0) return { reversed: 0, short: wanted, message: "points_already_spent" };

  const { createTransactionService } = require("../../../app/userWalletService/transactions/services/unifiedTransactionsService");
  const delta = { base: -amount, multiplier: 1, total: -amount };
  const trx = await createTransactionService(
    {
      user,
      companyOrganizer,
      organization,
      type: "adjustment",
      domainType,
      entityId: oid(entityId),
      allowNegative: false,
      description,
      ...(wallet === "companyLoyalty" ? { companyPoints: delta } : { globalPoints: delta }),
    },
    session,
  );
  if (!trx?.success || !trx.data?.length) return { reversed: 0, short: wanted, message: trx?.message || "not_reversed" };
  await lowerLifetimePoints({ wallet, userId: user, companyOrganizer, points: amount, session });
  return { reversed: amount, ...(wanted > amount ? { short: wanted - amount, message: "points_already_spent" } : {}) };
}

/** Takes back the share of what one record earned, per wallet, each wallet in its own transaction. */
async function reverseRecordPoints({ domainType, entityId, share, closes, description }) {
  const ledger = await pointsLedger({ domainType, entityId });
  const result = {};
  for (const [wallet, row] of Object.entries(ledger)) {
    const left = row.earned - row.reversed;
    const points = portion({ total: row.earned, left, share, closes });
    if (points <= 0) {
      result[wallet] = { reversed: 0 };
      continue;
    }
    result[wallet] = await inTransaction((session) =>
      takePoints({ wallet, domainType, entityId, points, description, session }),
    ).catch((err) => ({ reversed: 0, short: points, message: err.message }));
  }
  return result;
}

/* ------------------------------------------------------------ promotions */

const qtyOf = (list) => (list || []).reduce((n, i) => n + Number(i.quantity || 0), 0);

/**
 * The share of a menu item bonus to take back now. The bonus was paid per
 * item, so it follows the items an items refund returns; an amount refund
 * returns no items and leaves it until the closing refund. Bonuses with no
 * item record (before 2026-12-15) follow the money.
 */
function promotionShare({ promo, share, closes, items }) {
  if (closes || !promo.countedItems?.length) return share;
  const counted = qtyOf(promo.countedItems);
  if (!(counted > 0) || !items) return 0;
  const pool = { ...items };
  let back = 0;
  for (const it of promo.countedItems) {
    const key = String(it.menuItem);
    const take = Math.min(Number(it.quantity || 0), Number(pool[key] || 0));
    pool[key] = Number(pool[key] || 0) - take;
    back += take;
  }
  return back / counted;
}

async function reversePromotions({ source, share, closes, items, description }) {
  const PromotionsOrders = require("../../loyalty/promotions/models/Promotion/PromotionsOrders");
  const orders = await PromotionsOrders.find({
    "source.domainType": source.domainType,
    "source.entityId": oid(source.entityId),
    status: "redeemed",
  })
    .select("_id promotion promotionType countedItems")
    .lean();
  const out = [];
  for (const promo of orders) {
    const promoShare = promotionShare({ promo, share, closes, items });
    const points = promoShare > 0 || closes
      ? await reverseRecordPoints({ domainType: "promotionorders", entityId: promo._id, share: promoShare, closes, description })
      : {};
    if (closes) {
      // The purchase is gone: the promotion was never earned, and its claim limit frees up.
      await PromotionsOrders.updateOne(
        { _id: promo._id, status: "redeemed" },
        { $set: { status: "cancelled", cancelledAt: new Date(), cancelReason: "refund" } },
      );
    }
    out.push({ promotionOrder: promo._id, promotion: promo.promotion, points, cancelled: Boolean(closes) });
  }
  return out;
}

/* ------------------------------------------------------------ challenges */

const CHALLENGES = {
  club: {
    model: () => require("@LoyaltyChallengesOrdersModel").LoyaltyChallengesOrders,
    pointsDomain: "loyaltychallengesorders",
    rewardOrders: () => require("@LoyaltyRewardsOrdersModel").RewardsOrders,
    rewardSourceType: "loyaltychallengesorders",
  },
  global: {
    model: () => require("@GlobalChallengesOrdersModel").GlobalChallengesOrders,
    pointsDomain: "globalchallengeorders",
    rewardOrders: () => require("@GlobalRewardsOrdersModel").GlobalRewardsOrders,
    rewardSourceType: "globalchallengeorders",
  },
};

const isFrom = (source) => (c) => c.domainType === source.domainType && sameId(c.entityId, source.entityId);
const netOf = (c) => Math.max(0, Number(c.value || 0) - Number(c.reversed || 0));
// What the purchase brought; records from before `raw` existed counted all of it.
const rawOf = (c) => (c.raw == null ? Number(c.value || 0) : Number(c.raw));
const rawLeftOf = (c) => Math.max(0, rawOf(c) - Number(c.rawReversed || 0));

/** Spreads `amount` over records (in the order given), at most `room(c)` each. */
function spread(records, amount, room) {
  let rest = amount;
  return records.map((c) => {
    const take = Math.max(0, Math.min(room(c), rest));
    rest -= take;
    return take;
  });
}

/**
 * How much of one purchase's progress on one challenge comes back now.
 * First the part of what the purchase brought is taken (points: the refunded
 * share; buyMenuItem: the items an items refund returns, none on an amount
 * refund); progress comes back only as far as what is left no longer covers
 * what counted. So 3 cappuccinos that completed "buy 2" keep it when 1 is
 * refunded.
 */
function progressToTake({ mine, itemChallenge, share, closes, items }) {
  const left = mine.reduce((n, c) => n + netOf(c), 0);
  if (closes) return { amount: left, rawTakes: mine.map(rawLeftOf) };
  let rawTakes;
  if (itemChallenge) {
    const pool = { ...(items || {}) };
    rawTakes = mine.map((c) => {
      if (!items || !c.ref) return 0;
      const key = String(c.ref);
      const take = Math.min(rawLeftOf(c), Number(pool[key] || 0));
      pool[key] = Number(pool[key] || 0) - take;
      return take;
    });
  } else {
    const total = mine.reduce((n, c) => n + rawOf(c), 0);
    const rawLeft = mine.reduce((n, c) => n + rawLeftOf(c), 0);
    rawTakes = spread(mine, portion({ total, left: rawLeft, share, closes: false }), rawLeftOf);
  }
  const rawLeftAfter = mine.reduce((n, c, i) => n + rawLeftOf(c) - rawTakes[i], 0);
  return { amount: Math.max(0, left - Math.min(left, rawLeftAfter)), rawTakes };
}

/** Takes back what completing the challenge gave, inside `session`. */
async function takeBackReward({ cfg, order, description, session }) {
  const reward = order.challengeSnapshot?.reward || {};
  const type = reward.rewardType || null;

  if (type === "points") {
    const ledger = await pointsLedger({ domainType: cfg.pointsDomain, entityId: order._id, session });
    const points = {};
    for (const [wallet, row] of Object.entries(ledger)) {
      const left = row.earned - row.reversed;
      points[wallet] = left > 0
        ? await takePoints({ wallet, domainType: cfg.pointsDomain, entityId: order._id, points: left, description, session })
        : { reversed: 0 };
    }
    return { type, points };
  }

  if (type === "specialTicket") {
    if (!order.rewardTicketOrder) return { type, short: "ticket_order_unknown" };
    const { TicketingBookings } = require("@TicketingBookingsModel");
    const used = await TicketingBookings.countDocuments({ order: order.rewardTicketOrder, status: "used" }).session(session);
    const res = await TicketingBookings.updateMany(
      { order: order.rewardTicketOrder, status: { $in: ["pending", "valid"] } },
      { $set: { status: "cancelled" } },
      { session },
    );
    return {
      type,
      ticketOrder: order.rewardTicketOrder,
      ticketsCancelled: res.modifiedCount,
      ...(used ? { short: "ticket_already_used", ticketsUsed: used } : {}),
    };
  }

  if (["menuItem", "customReward", "linkedReward"].includes(type)) {
    const RewardOrders = cfg.rewardOrders();
    const issued = await RewardOrders.findOne({ sourceType: cfg.rewardSourceType, sourceId: order._id, revokedAt: null }).session(session);
    if (!issued) return { type, short: "reward_not_found" };
    if (issued.status !== "pending") {
      return { type, rewardOrder: issued._id, short: issued.status === "completed" ? "reward_already_redeemed" : `reward_${issued.status}` };
    }
    issued.status = "expired";
    issued.revokedAt = new Date();
    issued.revokedReason = "refund";
    await issued.save({ session });
    return { type, rewardOrder: issued._id, revoked: true };
  }

  return { type };
}

/**
 * One member's cycles of one challenge, as one line of progress: the
 * progress comes off the newest cycle first. So a newer cycle fills the gap
 * a refund leaves in an older completion; only when the newer cycles are
 * empty is a completion reopened and its reward taken back. Cycles emptied
 * above a reopened one are removed (their records move to it). Expired
 * cycles keep their state.
 */
async function reverseChallengeChain({ kind, cfg, user, challenge, source, share, closes, items, description, session }) {
  const Model = cfg.model();
  const cycles = await Model.find({ user, challenge, status: { $in: ["in-progress", "completed"] } })
    .sort({ createdAt: 1, _id: 1 })
    .session(session);
  // Newest records first: they come back first.
  const mine = cycles
    .flatMap((o) => o.contributions.filter(isFrom(source)))
    .sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));
  if (!mine.length) return null;
  const itemChallenge = cycles[0]?.challengeSnapshot?.taskType === "buyMenuItem";
  const { amount, rawTakes } = progressToTake({ mine, itemChallenge, share, closes, items });
  if (!(amount > 0) && !rawTakes.some((t) => t > 0)) return null;

  mine.forEach((c, i) => {
    c.rawReversed = Number(c.rawReversed || 0) + rawTakes[i];
  });
  spread(mine, amount, netOf).forEach((take, i) => {
    mine[i].reversed = Number(mine[i].reversed || 0) + take;
  });

  const out = { kind, challenge, progressReversed: amount, cycles: [] };
  let rest = amount;
  for (let i = cycles.length - 1; i >= 0 && rest > 0; i--) {
    const o = cycles[i];
    if (o.status === "in-progress") {
      const take = Math.min(Number(o.progress.current || 0), rest);
      o.progress.current = Number(o.progress.current || 0) - take;
      rest -= take;
      out.cycles.push({ challengeOrder: o._id, status: "in-progress", progressReversed: take });
      continue;
    }
    // Completed, and the newer cycles are empty: the completion no longer stands.
    const target = Number(o.progress.target || 0);
    const take = Math.min(target, rest);
    const reward = await takeBackReward({ cfg, order: o, description, session });
    o.status = "in-progress";
    o.rewardClaimed = false;
    o.rewardClaimedAt = null;
    o.progress.current = target - take;
    o.reversals.push({ at: new Date(), source, progressReversed: take, reward, description });
    rest -= take;
    out.cycles.push({ challengeOrder: o._id, status: "completed", reopened: true, progressReversed: take, reward });
  }
  if (rest > 0) out.short = rest;

  // One open cycle per member and challenge: the oldest open one stays.
  const open = cycles.filter((o) => o.status === "in-progress");
  const keep = open[0];
  const removed = [];
  for (const o of open.slice(1)) {
    keep.contributions.push(...o.contributions.map((c) => (c.toObject ? c.toObject() : c)));
    keep.progress.current = Math.min(
      Number(keep.progress.target || 0),
      Number(keep.progress.current || 0) + Number(o.progress.current || 0),
    );
    removed.push(o._id);
  }
  for (const o of cycles) {
    if (!removed.some((id) => sameId(id, o._id))) await o.save({ session });
  }
  if (removed.length) {
    await Model.deleteMany({ _id: { $in: removed } }, { session });
    out.mergedCycles = removed;
  }
  return out;
}

async function reverseChallenges({ source, share, closes, items, description }) {
  const out = [];
  for (const [kind, cfg] of Object.entries(CHALLENGES)) {
    const Model = cfg.model();
    const chains = await Model.aggregate([
      { $match: { contributions: { $elemMatch: { domainType: source.domainType, entityId: oid(source.entityId) } } } },
      { $group: { _id: { user: "$user", challenge: "$challenge" } } },
    ]);
    for (const { _id: chain } of chains) {
      const res = await inTransaction((session) =>
        reverseChallengeChain({ kind, cfg, user: chain.user, challenge: chain.challenge, source, share, closes, items, description, session }),
      ).catch((err) => ({ kind, challenge: chain.challenge, error: err.message }));
      if (res) out.push(res);
    }
  }
  return out;
}

/* ----------------------------------------------------------------- tiers */

/**
 * The level the refunded purchase got the member to comes back down (decided
 * 2026-12-15). Only when that level was reached at or after the purchase
 * earned its points (lastEvaluated, written only when the level changes) and
 * the 12-month points, net of refunds, no longer reach its entry points. The
 * member goes back to the level held before that promotion (previousLevel) or
 * to the highest level the remaining points reach, whichever is higher. A
 * level reached before the purchase is left to the retain-points demotion
 * cron, which counts net points too. After a refund lowered the level, no
 * further refund lowers it until the member is promoted again.
 */
async function reviseLevel({ wallet, source, user, companyOrganizer }) {
  const { UnifiedWalletTransactions } = require("@UnifiedWalletTransactionsModel");
  const { netEarnedPointsLast12Months } = require("../../transactions/earnedPointsWindow");
  const firstEarn = await UnifiedWalletTransactions.findOne({
    domainType: source.domainType,
    entityId: idMatch(source.entityId),
    walletType: wallet,
    type: "earn",
  })
    .sort({ createdAt: 1 })
    .select("createdAt")
    .lean();
  if (!firstEarn) return { changed: false, reason: "nothing_earned" };

  const club = wallet === "companyLoyalty";
  const Holder = club ? mongoose.model("ClubMembers") : mongoose.model("UserGlobalWallet");
  const LevelModel = club ? require("@TiersModel") : require("@GlobalStatusLevelsModel");
  const filter = club ? { user, companyOrganizer } : { user };
  const holder = await Holder.findOne(filter).lean();
  const state = club ? holder : holder?.global;
  if (!state?.level) return { changed: false, reason: "no_level" };
  const reachedAt = state.lastEvaluated ? new Date(state.lastEvaluated) : null;
  if (!reachedAt || reachedAt < firstEarn.createdAt) return { changed: false, reason: "level_reached_before_purchase" };
  if (state.levelRevisedByRefundAt && new Date(state.levelRevisedByRefundAt) >= reachedAt) {
    return { changed: false, reason: "already_lowered_by_refund" };
  }

  const tierKey = club ? holder.tierKey || "essential" : null;
  const entryOf = (lvl) => Number((club ? lvl?.[tierKey]?.entryPoints : lvl?.entryPoints) || 0);
  const levels = await LevelModel.find({ status: "active" }).lean();
  levels.sort((a, b) => entryOf(a) - entryOf(b));
  const current = levels.find((l) => sameId(l._id, state.level)) || (await LevelModel.findById(state.level).lean());
  if (!current) return { changed: false, reason: "level_not_found" };

  const net = await netEarnedPointsLast12Months({ userId: user, walletType: wallet, companyOrganizer });
  if (net >= entryOf(current)) return { changed: false, net };

  const below = levels.filter((l) => entryOf(l) < entryOf(current));
  if (!below.length) return { changed: false, net, reason: "lowest_level" };
  let target = null;
  for (const l of below) if (entryOf(l) <= net) target = l;
  const previous = state.previousLevel ? below.find((l) => sameId(l._id, state.previousLevel)) : null;
  if (previous && (!target || entryOf(previous) > entryOf(target))) target = previous;
  if (!target) target = below[0];

  const now = new Date();
  const prefix = club ? "" : "global.";
  await Holder.updateOne(filter, {
    $set: {
      [`${prefix}level`]: target._id,
      [`${prefix}previousLevel`]: null,
      [`${prefix}lastEvaluated`]: now,
      [`${prefix}levelRevisedByRefundAt`]: now,
    },
  });

  try {
    const { sendUserNotifications } = require("../../../controllers/communicationController");
    const { NotificationTypes } = require("@NotificationsModel");
    sendUserNotifications({
      recipientIds: [String(user)],
      titleKey: club ? "level_updated_title" : "global_level_updated_title",
      bodyKey: club ? "level_updated_body" : "global_level_updated_body",
      bodyValues: { levelTitle: target.title },
      data: {
        type: NotificationTypes.LEVEL_DEMOTED,
        levelId: target._id,
        objectType: club ? "tiers" : "globalstatuslevels",
        ...(club ? { companyOrganizer } : {}),
      },
      sender: club ? companyOrganizer : null,
      objectId: target._id,
      image: null,
    }).catch((err) => console.error("[refund-loyalty] level notice:", err.message));
  } catch (err) {
    console.error("[refund-loyalty] level notice:", err.message);
  }
  return { changed: true, from: current._id, to: target._id, toTitle: target.title, net };
}

/** True when any step of this run took points or progress back. */
function tookSomethingBack(value) {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([key, v]) => ((key === "reversed" || key === "progressReversed") && Number(v) > 0) || tookSomethingBack(v),
  );
}

async function reviseLevels({ source, ledger }) {
  const out = {};
  for (const [wallet, row] of Object.entries(ledger)) {
    if (!row.user || (wallet === "companyLoyalty" && !row.companyOrganizer)) continue;
    out[wallet] = await reviseLevel({ wallet, source, user: row.user, companyOrganizer: row.companyOrganizer }).catch((err) => ({
      changed: false,
      error: err.message,
    }));
  }
  return out;
}

/* ------------------------------------------------------------------ run */

/**
 * @param {object} p
 * @param {{ domainType: string, entityId: any }} p.source  the refunded purchase
 *        (menuorders / userreservations / ticketingorders + its id)
 * @param {number}  p.share   refunded part of the purchase, 0..1
 * @param {boolean} p.closes  true when this refund closes the purchase (takes the rest)
 * @param {Object<string, number>|null} p.items  menu item id → quantity an items
 *        refund returns; null for an amount refund (menu item bonuses and
 *        buyMenuItem progress then stay until the closing refund)
 * @param {string}  p.label   e.g. the refund number, for the wallet history
 * @returns {{ points, promotions, challenges, levels }} the wallet keys of `points`
 *          (companyLoyalty / globalWallet) keep the shape refunds stored before.
 */
async function reverseLoyaltyForPurchase({ source, share = 1, closes = false, items = null, label = "" }) {
  if (!source?.domainType || !source?.entityId) return { skipped: "no_source" };
  const description = `Refund${label ? ` ${label}` : ""}`;
  const points = await reverseRecordPoints({ domainType: source.domainType, entityId: source.entityId, share, closes, description });
  const promotions = await reversePromotions({ source, share, closes, items, description }).catch((err) => ({ error: err.message }));
  const challenges = await reverseChallenges({ source, share, closes, items, description }).catch((err) => ({ error: err.message }));
  // Levels only move when this run took something back: a repeat run changes nothing.
  const levels = tookSomethingBack({ points, promotions, challenges })
    ? await reviseLevels({ source, ledger: await pointsLedger({ domainType: source.domainType, entityId: source.entityId }) }).catch(
        (err) => ({ error: err.message }),
      )
    : {};
  return { ...points, points, promotions, challenges, levels };
}

module.exports = { reverseLoyaltyForPurchase, lowerLifetimePoints, portion };
