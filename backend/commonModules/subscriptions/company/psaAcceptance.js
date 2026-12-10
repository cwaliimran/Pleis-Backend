/**
 * PSA + DPA acceptance on subscription (Requirement Set #100; Subscription spec v3.5 §8;
 * legalConstants: "accepted on subscription / module activation"): the organizer accepts
 * the latest Partner Service Agreement with its Data Processing Agreement before the
 * first payment and again with every change to the plan. One consent row per document
 * (the consent log is append-only).
 */
const { LEGAL_DOCUMENT_TYPES } = require("../../legal/legalConstants");

async function latest(type) {
  const { getLatestDocument } = require("../../legal/legalService");
  return getLatestDocument(type);
}

/** Throws psa_acceptance_required unless accepted is true; logs PSA and DPA consent. */
async function acceptPsaForSubscription({ accepted, userId, context = {}, meta = {} }) {
  const [psa, dpa] = await Promise.all([latest(LEGAL_DOCUMENT_TYPES.PSA), latest(LEGAL_DOCUMENT_TYPES.DPA)]);
  if (!psa) return { skipped: "psa_not_published" };
  if (accepted !== true) {
    const err = new Error("psa_acceptance_required");
    err.code = "psa_acceptance_required";
    err.statusCode = 409;
    err.details = { psaVersion: psa.version, dpaVersion: dpa?.version || null };
    throw err;
  }
  const { logConsent } = require("../../legal/legalService");
  const rows = [];
  for (const doc of [psa, dpa].filter(Boolean)) {
    rows.push(
      await logConsent({
        userId,
        userType: "organizer",
        documentType: doc.type,
        document: doc._id,
        documentVersion: doc.version,
        context: { source: "subscription", ...context },
        meta,
      }),
    );
  }
  // Same snapshot registration / re-acceptance keeps, read by Partner Dashboard → Legal.
  const set = {};
  rows.forEach((row) => {
    set[`legalAcceptances.${row.documentType}`] = { version: Number(row.documentVersion), document: row.document, acceptedAt: row.acceptedAt };
  });
  if (Object.keys(set).length) {
    const { User } = require("../../../models/UserModel");
    await User.updateOne({ _id: userId }, { $set: set });
  }
  return { accepted: rows.length };
}

module.exports = { acceptPsaForSubscription };
