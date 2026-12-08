/**
 * Checkout legal block for tickets and reservations (Requirement Set #104;
 * PLEIS Legal & Pricing Compliance spec v2, 1.2 + 5).
 *
 * The app sends, with the booking:
 *   confirmations: {
 *     termsAccepted: true,          // "I accept the Sales Terms."
 *     salesTermsVersion: 3,         // version of the Sales Terms shown (optional)
 *     ageConfirmed: true,           // "I confirm I am at least 16 years old."
 *     withdrawalWaivers: [ticketId] // one per fixed date-and-time ticket in the cart
 *   }
 *
 * Every ticket belongs to an Event whose schedule.startDateTime is required, so every
 * ticket is for an event on a specific date and time and needs its own waiver.
 * Each tick is written to the append-only consent log with the order as context.
 */
const { LEGAL_DOCUMENT_TYPES, CONSENT_TYPES, CHECKOUT_CONSENT_TEXTS } = require("./legalConstants");

const isTrue = (v) => v === true || v === "true";

const fail = (message, statusCode = 400, data = null) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (data) err.data = data;
  return err;
};

/** Distinct ticket ids in a ticketings payload ([{ ticketId }]). */
const ticketIdsOf = (ticketings = []) => [
  ...new Set((Array.isArray(ticketings) ? ticketings : []).map((t) => String(t?.ticketId || "")).filter(Boolean)),
];

const normalize = (confirmations) => {
  const c = confirmations && typeof confirmations === "object" ? confirmations : {};
  const version = c.salesTermsVersion != null && c.salesTermsVersion !== "" ? Number(c.salesTermsVersion) : null;
  return {
    salesTermsAccepted: isTrue(c.termsAccepted) || isTrue(c.salesTermsAccepted),
    salesTermsVersion: Number.isInteger(version) && version > 0 ? version : null,
    ageConfirmed: isTrue(c.ageConfirmed),
    withdrawalWaivers: new Set((Array.isArray(c.withdrawalWaivers) ? c.withdrawalWaivers : []).map(String)),
  };
};

/**
 * Throws (statusCode 400 / 409) unless every required box was ticked.
 * Returns the normalised confirmations for logCheckoutConsent.
 */
const assertCheckoutConsent = async ({ confirmations, ticketIds = [] }) => {
  const c = normalize(confirmations);
  if (!c.salesTermsAccepted) throw fail("sales_terms_acceptance_required");
  if (!c.ageConfirmed) throw fail("age_confirmation_required");
  const missing = ticketIds.filter((id) => !c.withdrawalWaivers.has(String(id)));
  if (missing.length) throw fail("withdrawal_waiver_required", 400, { ticketIds: missing });

  if (c.salesTermsVersion != null) {
    const { getLatestDocument } = require("./legalService");
    const latest = await getLatestDocument(LEGAL_DOCUMENT_TYPES.SALES_TERMS);
    if (latest && latest.version !== c.salesTermsVersion) {
      throw fail("legal_document_version_outdated", 409, {
        type: LEGAL_DOCUMENT_TYPES.SALES_TERMS,
        latestVersion: latest.version,
      });
    }
  }
  return c;
};

/**
 * Append the consent rows for one checkout: Sales Terms, 16+, and one withdrawal
 * waiver per ticket. Pass the booking's session so a rolled-back booking leaves no rows.
 */
const logCheckoutConsent = async ({ user, req, consent, ticketIds = [], context = {}, session }) => {
  const legalService = require("./legalService");
  const userType = user?.accountState?.userType || user?.userType || "user";
  const base = { source: "checkout", ...context };

  await legalService.acceptDocuments({
    user: { _id: user._id, accountState: { userType } },
    acceptances: [{ type: LEGAL_DOCUMENT_TYPES.SALES_TERMS, ...(consent.salesTermsVersion ? { version: consent.salesTermsVersion } : {}) }],
    source: "checkout",
    req,
    session,
    extraContext: context,
  });

  const meta = legalService.requestMeta(req);
  const age = CHECKOUT_CONSENT_TEXTS[CONSENT_TYPES.AGE_16];
  await legalService.logConsent({
    userId: user._id,
    userType,
    documentType: CONSENT_TYPES.AGE_16,
    documentVersion: age.version,
    context: { ...base, text: age.text },
    meta,
    session,
  });

  const waiver = CHECKOUT_CONSENT_TEXTS[CONSENT_TYPES.WITHDRAWAL_WAIVER];
  for (const ticketId of ticketIds) {
    await legalService.logConsent({
      userId: user._id,
      userType,
      documentType: CONSENT_TYPES.WITHDRAWAL_WAIVER,
      documentVersion: waiver.version,
      context: { ...base, ticketId: String(ticketId), text: waiver.text },
      meta,
      session,
    });
  }
};

module.exports = { assertCheckoutConsent, logCheckoutConsent, ticketIdsOf };
