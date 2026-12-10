/**
 * All Monri payment settings come from .env (dev / prod / Azure).
 * No host, key, currency, or callback URL is hardcoded.
 */
function requiredEnv(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) {
    throw new Error(`${name} is required in environment (dev/prod Azure App Settings)`);
  }
  return value;
}

function getMonriBaseUrl() {
  return requiredEnv("MONRI_BASE_URL").replace(/\/$/, "");
}

function getMonriKey() {
  return requiredEnv("MONRI_KEY");
}

function getMonriAuthToken() {
  return requiredEnv("MONRI_AUTH_TOKEN");
}

function getMonriSuccessUrl() {
  return requiredEnv("SUCCESS_URL");
}

function getMonriCancelUrl() {
  return requiredEnv("CANCEL_URL");
}

/**
 * Web (admin panel) payments return here instead of the app's success / cancel URL:
 * the backend checks the result, then sends the browser to the admin panel.
 * Default: SUCCESS_URL / CANCEL_URL with /success → /web-return, /cancel → /web-cancel.
 */
function getMonriWebReturnUrl() {
  return process.env.MONRI_WEB_RETURN_URL || getMonriSuccessUrl().replace(/\/success(\?.*)?$/, "/web-return");
}

function getMonriWebCancelUrl() {
  return process.env.MONRI_WEB_CANCEL_URL || getMonriCancelUrl().replace(/\/cancel(\?.*)?$/, "/web-cancel");
}

function getMonriCurrency() {
  return requiredEnv("MONRI_CURRENCY");
}

function getMonriLanguage() {
  return requiredEnv("MONRI_LANGUAGE");
}

function getMonriCountry() {
  return requiredEnv("MONRI_COUNTRY");
}

function getMonriLocale() {
  return requiredEnv("MONRI_LOCALE");
}

/** Monri Components.js environment: "test" or "prod" */
function getMonriComponentsEnv() {
  const value = requiredEnv("MONRI_COMPONENTS_ENV").toLowerCase();
  if (value !== "test" && value !== "prod") {
    throw new Error("MONRI_COMPONENTS_ENV must be test or prod");
  }
  return value;
}

function getMonriWebhookSecret() {
  return requiredEnv("MONRI_WEBHOOK_SECRET");
}

/**
 * Saved cards (Monri v1.4 §5.1) need tokenization ("secure vault") switched on
 * for the merchant account by Monri (§10). Until then Monri refuses any form
 * with tokenize_pan_offered, so the save box is offered only when this is "true".
 */
function isMonriTokenizationEnabled() {
  return process.env.MONRI_TOKENIZATION_ENABLED === "true";
}

module.exports = {
  isMonriTokenizationEnabled,
  getMonriBaseUrl,
  getMonriKey,
  getMonriAuthToken,
  getMonriSuccessUrl,
  getMonriCancelUrl,
  getMonriWebReturnUrl,
  getMonriWebCancelUrl,
  getMonriCurrency,
  getMonriLanguage,
  getMonriCountry,
  getMonriLocale,
  getMonriComponentsEnv,
  getMonriWebhookSecret,
};
