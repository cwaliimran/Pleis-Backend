// ORIGINAL flat ticketing service fee (restore if needed):
// const TAX_RATE_BOOKING = 0.06;

/**
 * Ticketing service fee — DOC / Core / Payout §4.2:
 *   fee = min(base, 30 EUR) + 8% of item
 * Worked example: ticket 30.00 EUR → 3.00 + 2.40 = 5.40 EUR (540 cents).
 * Compute in integer cents; never use floats for the final amount.
 */
const SERVICE_FEE_BASE_CENTS = 300; // 3.00 EUR
const SERVICE_FEE_BASE_CAP_CENTS = 3000; // 30.00 EUR
const SERVICE_FEE_RATE = 0.08;

/**
 * Reservation min-spend voucher: no Pleis tax/service fee on the prepaid voucher.
 * Tax applies later on menu items when the voucher is spent (organizer fiscalizes those).
 * Kept at 0 — do not reintroduce a reservation tax line on payment confirmations.
 */
const TAX_RATE_RESERVATION = 0;

/**
 * When true, reservations that require payment are marked paid immediately on create
 * (no Monri / gateway). For frontend testing while Monri is unavailable.
 * Set to false before production or when Monri is live again.
 */
const BYPASS_RESERVATION_PAYMENT = false;

/**
 * App-level defaults for public brand URLs / emails / deep links.
 * Prefer process.env.* when set; these are fallbacks so call sites never re-hardcode.
 */
const PLEIS_WEB = "https://pleis.hr";
const PLEIS_SUPPORT_EMAIL = "support@pleis.hr";
const PLEIS_MAIL_DOMAIN = "pleis.ai";
const PLEIS_APP_SCHEME = "com.pleis";
const PLEIS_IOS_STORE_URL = "https://apps.apple.com/app/id6538720292";
const PLEIS_ANDROID_STORE_URL =
  "https://play.google.com/store/apps/details?id=com.Efuria.org";
const MAILGUN_API_BASE = "https://api.mailgun.net";
const FIREBASE_DATABASE_URL = "https://pleis-4fb7b.firebaseio.com";

/** Stable CORS allowlist brand origins (machine/LAN IPs belong in EXTRA_CORS_ORIGINS). */
const CORS_BRAND_ORIGINS = [
  // Admin panel behind Azure Front Door.
  "https://pleis.app",
  "https://www.pleis.app",
  "https://admin.pleis.app",
  "https://pleis.com",
  "https://www.pleis.com",
  "https://dev.pleis.com",
  "https://www.dev.pleis.com",
  "http://localhost:4003",
  "https://pleis.vercel.app",
];

/**
 * Ledger rate defaults (Logging Schema v17 rate snapshots; Subscription v3.5 §1.1).
 * Fractions: 0.015 = 1.5 %. Order of precedence when a payment is recorded:
 *   1. the Company's own override (CompanySubscription.comm)
 *   2. Price Management (SubscriptionSettings.commissions.processingFee, …)
 *   3. .env: PLEIS_PROCESSING_RATE, PLEIS_GATEWAY_RATE (no .env value for the
 *      reservation commission, floor or cap: they are set in Price Management)
 *   4. these constants
 * The gateway rate can also be versioned in the psp_rate collection (PspRate model).
 */
const LEDGER_RATE_DEFAULTS = {
  processingRate: 0.015, // processing fee, ordering + reservations, on the captured amount
  gatewayRate: 0.01, // Monri retention, Pleis cost
  reservationCommission: 0,
  reservationFloorCents: 0,
  reservationCapCents: null, // null = no cap
};

/** Default allowlist for createAdmin when ADMIN_SIGNUP_ALLOWED_IPS is unset. */
const ADMIN_SIGNUP_ALLOWED_IPS = ["127.0.0.1", "::1"];

function envOr(key, fallback) {
  const v = process.env[key];
  if (v == null) return fallback;
  const trimmed = String(v).trim();
  return trimmed === "" ? fallback : trimmed;
}

function resolvePleisWeb() {
  return envOr("PLEIS_WEB", PLEIS_WEB);
}

function resolvePleisSupportEmail() {
  return envOr("PLEIS_SUPPORT_EMAIL", PLEIS_SUPPORT_EMAIL);
}

function resolvePleisMailDomain() {
  return envOr("MAILGUN_DOMAIN", PLEIS_MAIL_DOMAIN);
}

function resolvePleisAppScheme() {
  return envOr("PLEIS_APP_SCHEME", PLEIS_APP_SCHEME);
}

function resolvePleisIosStoreUrl() {
  return envOr("PLEIS_IOS_STORE_URL", PLEIS_IOS_STORE_URL);
}

function resolvePleisAndroidStoreUrl() {
  return envOr("PLEIS_ANDROID_STORE_URL", PLEIS_ANDROID_STORE_URL);
}

// App identity used for verified links (Android App Links / iOS Universal
// Links) and for the Android "open app or store" intent (#82, #84).
const PLEIS_ANDROID_PACKAGE = "com.Efuria.org";
/** Staff (business) app package — staff pushes are locked to it on Android. */
const PLEIS_STAFF_ANDROID_PACKAGE = "com.pleisbussiness";
const PLEIS_IOS_APP_IDS = "BUKST6P34T.com.Efuria.org";

/**
 * Base of every public link the app hands out — QR / share deep links
 * (#59, #82, #83), referral share links and the "open in app" link in
 * confirmation emails. PLEIS_LINK_BASE_URL is the server root that serves
 * them (e.g. https://go.pleis.hr/); until it is set the API base is used.
 */
function resolvePleisLinkBase() {
  const base = envOr("PLEIS_LINK_BASE_URL", envOr("API_BASE_URL", ""));
  if (!base) return "";
  return base.endsWith("/") ? base : `${base}/`;
}

/**
 * Base of the public links under `api/` (referral, club invite, "open in the
 * app" in emails). The link domain may forward only `/q/*` and `/.well-known/*`
 * to the backend (pleis.app is the website behind Front Door and answers 404
 * for `/api/...`), so these links go to the API host, which serves the backend
 * at its root. PLEIS_API_LINK_BASE_URL overrides it; otherwise it is the root
 * of API_BASE_URL, and the link base when neither is set.
 */
function resolvePleisApiLinkBase() {
  const explicit = envOr("PLEIS_API_LINK_BASE_URL", "");
  if (explicit) return explicit.endsWith("/") ? explicit : `${explicit}/`;
  const apiBase = envOr("API_BASE_URL", "");
  if (apiBase) {
    try {
      return `${new URL(apiBase).origin}/`;
    } catch (error) {
      // Not a full URL: fall back to the link base.
    }
  }
  return resolvePleisLinkBase();
}

/**
 * The one place public links are built: `<link base><path>`.
 * `path` is relative to the server root, e.g. `q/<token>` or
 * `api/v1/app/global-referral/share?id=…`. Paths under `api/` use the API
 * link base (see resolvePleisApiLinkBase). Empty when no base is configured.
 */
function buildPleisLink(path) {
  const cleanPath = String(path || "").replace(/^\/+/, "");
  const base = /^api\//.test(cleanPath) ? resolvePleisApiLinkBase() : resolvePleisLinkBase();
  if (!base) return "";
  return `${base}${cleanPath}`;
}

function resolvePleisAndroidPackage() {
  return envOr("PLEIS_ANDROID_PACKAGE", PLEIS_ANDROID_PACKAGE);
}

function resolvePleisStaffAndroidPackage() {
  return envOr("PLEIS_STAFF_ANDROID_PACKAGE", PLEIS_STAFF_ANDROID_PACKAGE);
}

/** SHA-256 fingerprints of the app signing certificates (Play Console → App signing), comma separated. */
function resolvePleisAndroidCertFingerprints() {
  return envOr("PLEIS_ANDROID_SHA256_FINGERPRINTS", "")
    .split(",")
    .map((value) => value.trim().toUpperCase())
    .filter(Boolean);
}

/** "<TEAM_ID>.<bundle id>" entries, comma separated. */
function resolvePleisIosAppIds() {
  return envOr("PLEIS_IOS_APP_IDS", PLEIS_IOS_APP_IDS)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function resolveMailgunApiBase() {
  return envOr("MAILGUN_BASE_URL", MAILGUN_API_BASE);
}

function resolveFirebaseDatabaseUrl() {
  return envOr("FIREBASE_DATABASE_URL", FIREBASE_DATABASE_URL);
}

/** Default Mailgun From header: Pleis <noreply@{MAILGUN_DOMAIN}> */
function resolveMailFrom() {
  return envOr(
    "MAIL_FROM",
    `Pleis <noreply@${resolvePleisMailDomain()}>`,
  );
}

function resolveAdminSignupAllowedIps() {
  const raw = process.env.ADMIN_SIGNUP_ALLOWED_IPS;
  if (raw == null || String(raw).trim() === "") {
    return [...ADMIN_SIGNUP_ALLOWED_IPS];
  }
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function computeTicketingServiceFeeCents(itemPriceCents) {
  const price = Math.max(0, Math.round(Number(itemPriceCents) || 0));
  if (price <= 0) return 0;
  const base = Math.min(SERVICE_FEE_BASE_CENTS, SERVICE_FEE_BASE_CAP_CENTS);
  const percent = Math.round(price * SERVICE_FEE_RATE);
  return base + percent;
}

/**
 * Ticketing service fee per ticket (Subscription spec v3.5 §1.1; Payout v16 §4, which
 * withdraws the "base up to 30 EUR + 8 %" wording): ( rate × ticket price + fixed ) × (1 + VAT),
 * shown to the buyer gross. svc = { rate (%), fix (EUR), vat (%) } — the Company's own values,
 * else Price Management. Integer cents, half up.
 */
function computeServiceFeeCents(itemPriceCents, svc = {}) {
  const price = Math.max(0, Math.round(Number(itemPriceCents) || 0));
  if (price <= 0) return 0;
  const netCents = Math.round((Number(svc.rate || 0) / 100) * price + Number(svc.fix || 0) * 100 + 1e-9);
  return Math.round(netCents * (1 + Number(svc.vat || 0) / 100) + 1e-9);
}

function computeTicketingServiceFeeEur(itemPriceEur) {
  const cents = Math.round(Number(itemPriceEur || 0) * 100);
  return computeTicketingServiceFeeCents(cents) / 100;
}

module.exports = {
  LEDGER_RATE_DEFAULTS,
  // TAX_RATE_BOOKING, // ORIGINAL 6% — commented; use SERVICE_FEE_* + computeTicketingServiceFee*
  SERVICE_FEE_BASE_CENTS,
  SERVICE_FEE_BASE_CAP_CENTS,
  SERVICE_FEE_RATE,
  computeTicketingServiceFeeCents,
  computeTicketingServiceFeeEur,
  computeServiceFeeCents,
  TAX_RATE_RESERVATION,
  BYPASS_RESERVATION_PAYMENT,

  PLEIS_WEB,
  PLEIS_SUPPORT_EMAIL,
  PLEIS_MAIL_DOMAIN,
  PLEIS_APP_SCHEME,
  PLEIS_IOS_STORE_URL,
  PLEIS_ANDROID_STORE_URL,
  MAILGUN_API_BASE,
  FIREBASE_DATABASE_URL,
  CORS_BRAND_ORIGINS,
  ADMIN_SIGNUP_ALLOWED_IPS,

  resolvePleisWeb,
  resolvePleisSupportEmail,
  resolvePleisMailDomain,
  resolvePleisAppScheme,
  resolvePleisIosStoreUrl,
  resolvePleisAndroidStoreUrl,
  resolvePleisLinkBase,
  buildPleisLink,
  resolvePleisAndroidPackage,
  resolvePleisStaffAndroidPackage,
  resolvePleisAndroidCertFingerprints,
  resolvePleisIosAppIds,
  resolveMailgunApiBase,
  resolveFirebaseDatabaseUrl,
  resolveMailFrom,
  resolveAdminSignupAllowedIps,
};
