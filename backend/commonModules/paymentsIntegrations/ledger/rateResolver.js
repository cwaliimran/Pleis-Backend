/**
 * Rates snapshotted onto a ledger row at write time (Logging Schema v17
 * commission_rate_snapshot, processing_rate_snapshot, gateway_rate_snapshot,
 * commission_floor_cents, commission_cap_cents).
 *
 * Resolution order (v17 commission_rate_snapshot):
 *   1. the Company's own override               — phase 3 (CompanySubscription)
 *   2. the platform default in Price Management (SubscriptionSettings.commissions)
 *   3. environment defaults (local / tests)
 * The gateway rate is global: the latest psp_rate row valid at the capture time.
 */
const { normalizeRate } = require("./feeModel");
const { LEDGER_RATE_DEFAULTS } = require("../../../config/CONSTANTS");

// Defaults live in config/CONSTANTS.js; .env (PLEIS_PROCESSING_RATE, …) overrides them.
const DEFAULT_GATEWAY_RATE = LEDGER_RATE_DEFAULTS.gatewayRate;
const DEFAULT_PROCESSING_RATE = LEDGER_RATE_DEFAULTS.processingRate;

const MODULE_KEYS = {
  ORDERING: "orderingCommission",
  TICKETING: "ticketingCommission",
  RESERVATION: "reservationCommission",
};

const envRate = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
};

const euroToCents = (v) =>
  v === undefined || v === null || v === "" || !Number.isFinite(Number(v))
    ? null
    : Math.round(Number(v) * 100);

function envDefaults() {
  return {
    orderingCommission: envRate("PLEIS_ORDERING_COMMISSION", 0),
    ticketingCommission: envRate("PLEIS_TICKETING_COMMISSION", 0),
    reservationCommission: envRate("PLEIS_RESERVATION_COMMISSION", LEDGER_RATE_DEFAULTS.reservationCommission),
    processingFee: envRate("PLEIS_PROCESSING_RATE", DEFAULT_PROCESSING_RATE),
    reservationFloorCents: envRate("PLEIS_RESERVATION_FLOOR_CENTS", LEDGER_RATE_DEFAULTS.reservationFloorCents),
    reservationCapCents: envRate("PLEIS_RESERVATION_CAP_CENTS", LEDGER_RATE_DEFAULTS.reservationCapCents),
  };
}

async function loadPlatformSettings() {
  try {
    const { SubscriptionSettings } = require("../../subscriptions/SubscriptionSettings");
    const doc = await SubscriptionSettings.findOne({}).select("commissions").lean();
    return doc?.commissions || null;
  } catch {
    return null; // isolated scripts without a connection
  }
}

async function loadGatewayRate(at = new Date(), provider = "monri") {
  try {
    const PspRate = require("./PspRate.model");
    const row = await PspRate.findOne({ provider, validFrom: { $lte: at } })
      .sort({ validFrom: -1 })
      .lean();
    if (row && Number.isFinite(Number(row.rate))) return { rate: Number(row.rate), id: row._id };
  } catch {
    /* no connection */
  }
  return { rate: envRate("PLEIS_GATEWAY_RATE", DEFAULT_GATEWAY_RATE), id: null };
}

/**
 * @param {{ companyId?: any, module: string, at?: Date, provider?: string,
 *           platform?: object, gateway?: {rate:number,id:any} }} args
 *   `platform` / `gateway` may be passed in to resolve many rows with one read
 *   (migration, statement).
 * @returns {Promise<{commission:number, processing:number, gateway:number,
 *           floorCents:number|null, capCents:number|null, source:string, pspRateId:any}>}
 */
async function resolveRates({ module, at = new Date(), provider = "monri", platform, gateway } = {}) {
  const env = envDefaults();
  const settings = platform !== undefined ? platform : await loadPlatformSettings();
  const gw = gateway || (await loadGatewayRate(at, provider));
  const pick = (key, fallback) =>
    settings && settings[key] !== undefined && settings[key] !== null ? settings[key] : fallback;

  const commissionKey = MODULE_KEYS[module];
  const commission = commissionKey ? normalizeRate(pick(commissionKey, env[commissionKey])) : 0;
  const processing =
    module === "ORDERING" || module === "RESERVATION"
      ? normalizeRate(pick("processingFee", env.processingFee))
      : 0;

  const isReservation = module === "RESERVATION";
  const floorCents = isReservation
    ? euroToCents(settings?.reservationCommissionFloor) ?? env.reservationFloorCents ?? 0
    : null;
  const capCents = isReservation
    ? euroToCents(settings?.reservationCommissionCap) ?? env.reservationCapCents ?? null
    : null;

  return {
    commission,
    processing,
    gateway: normalizeRate(gw.rate),
    floorCents,
    capCents,
    source: settings ? "price_management" : "platform_default",
    pspRateId: gw.id || null,
  };
}

module.exports = {
  DEFAULT_GATEWAY_RATE,
  DEFAULT_PROCESSING_RATE,
  resolveRates,
  loadPlatformSettings,
  loadGatewayRate,
};
