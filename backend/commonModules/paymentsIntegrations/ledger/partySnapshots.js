/**
 * Party snapshots on ledger rows (Logging Schema v17, transactions: Party 2 —
 * ORGANIZER and Party 3 — BUYER; plan 01 "organizer / buyer snapshots").
 *
 *   organizerSnapshot  legalName, taxId (OIB), address (one line), venueName
 *                      = Billko tokens ORGANIZER_LEGAL_NAME / OIB / ADDRESS / VENUE_NAME
 *   billingSnapshot    type person | company, firstName, lastName, companyName, taxId,
 *                      email, street, streetNumber, city, postalCode, country
 *                      = Billko billingInformation, split the way it is sent
 *
 * Copied at capture so a document can be reproduced after the company or the
 * guest edits their data. Buyer source, first found: the billing data entered at
 * checkout (ticket order / reservation), the guest's active billing record, the
 * account. A subscription's buyer is the organizer company itself.
 */
const mongoose = require("mongoose");

const ORDER_COLLECTION = { TICKETING: "ticketingorders", RESERVATION: "userreservations", ORDERING: "menuorders" };

const clean = (v) => {
  const s = String(v ?? "").trim();
  return s || null;
};

/** Billko billingInformation → billingSnapshot. */
function billingSnapshotFrom(info) {
  if (!info) return null;
  const a = info.address || {};
  return {
    type: info.type === 2 ? "company" : "person",
    firstName: clean(info.firstName),
    lastName: clean(info.lastName),
    companyName: clean(info.companyName),
    taxId: clean(info.personalIdentificationNumber),
    email: clean(info.emailAddress),
    street: clean(a.street),
    streetNumber: clean(a.streetNumber),
    city: clean(a.city),
    postalCode: clean(a.zipCode),
    country: clean(a.countryCode),
  };
}

async function organizerSnapshotOf({ companyOrganizer, organization }) {
  if (!companyOrganizer && !organization) return null;
  const { getOrganizerParty } = require("../billko/billkoCredentials");
  const org = organization
    ? await mongoose.connection.collection("organizations").findOne({ _id: new mongoose.Types.ObjectId(String(organization)) }, { projection: { basicInfo: 1, location: 1 } })
    : null;
  const party = await getOrganizerParty(companyOrganizer || null, org).catch(() => null);
  if (!party) return null;
  return {
    legalName: clean(party.companyName),
    taxId: clean(party.oib),
    address: clean(party.address),
    venueName: clean(org?.basicInfo?.name || party.venueName),
  };
}

async function guestBillingOf({ module, orderId, user }) {
  const db = mongoose.connection;
  const { buildBillingInformation } = require("../billko/billkoInvoiceBuilder");
  let billing = null;
  const collection = ORDER_COLLECTION[module];
  if (collection && orderId && mongoose.isValidObjectId(String(orderId))) {
    const order = await db.collection(collection).findOne({ _id: new mongoose.Types.ObjectId(String(orderId)) }, { projection: { userBillingInformation: 1 } });
    if (order?.userBillingInformation) {
      billing = await db.collection("userbillinginformations").findOne({ _id: order.userBillingInformation });
    }
  }
  if (!billing && user) {
    billing = await db.collection("userbillinginformations").findOne({ user: new mongoose.Types.ObjectId(String(user)), status: "active" });
  }
  const account = user
    ? await db.collection("users").findOne({ _id: new mongoose.Types.ObjectId(String(user)) }, { projection: { firstName: 1, lastName: 1, email: 1 } })
    : null;
  if (!billing && !account) return null;
  const snap = billingSnapshotFrom(
    buildBillingInformation(
      { ...(billing || {}), email: billing?.email || account?.email },
      { firstName: account?.firstName, lastName: account?.lastName, email: account?.email },
    ),
  );
  // The Billko request builder fills a missing street with "Address" / "1"; a snapshot
  // records only what was entered.
  if (!String(billing?.billingAddress?.address || "").trim()) {
    snap.street = null;
    snap.streetNumber = null;
  }
  return snap;
}

async function companyBillingOf(companyOrganizer) {
  if (!companyOrganizer) return null;
  const { buildOrganizerBillingInformation } = require("../../fiscalDocuments/invoice/subscriptionBuilder");
  const user = await mongoose.connection
    .collection("users")
    .findOne({ _id: new mongoose.Types.ObjectId(String(companyOrganizer)) }, { projection: { firstName: 1, lastName: 1, email: 1, companyDetails: 1 } });
  return user ? billingSnapshotFrom(buildOrganizerBillingInformation(user, null)) : null;
}

/** Both snapshots of one purchase row. Never throws: a missing snapshot is null. */
async function buildPartySnapshots({ module, orderId, organization, companyOrganizer, user }) {
  const out = { organizerSnapshot: null, billingSnapshot: null };
  try {
    out.organizerSnapshot = await organizerSnapshotOf({ companyOrganizer, organization });
  } catch (err) {
    console.error("[ledger] organizer snapshot failed:", err.message);
  }
  try {
    out.billingSnapshot = module === "SUBSCRIPTION" ? await companyBillingOf(companyOrganizer || user) : await guestBillingOf({ module, orderId, user });
  } catch (err) {
    console.error("[ledger] billing snapshot failed:", err.message);
  }
  return out;
}

module.exports = { buildPartySnapshots, billingSnapshotFrom };
