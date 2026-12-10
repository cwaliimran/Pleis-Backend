function isAdminUser(user) {
  return user?.userType === "admin";
}

/** Invoices only Pleis and the guest may see (Billko §10.3; Requirement Set #8). */
const ORGANIZER_HIDDEN_KINDS = new Set(["service_fee", "cancel_fee"]);
/** Invoices a guest is the buyer of: never Pleis↔organizer B2B bills. */
const GUEST_HIDDEN_KINDS = new Set(["commission", "subscription", "subscription_refund"]);

function canViewInvoice(user, invoice) {
  if (!invoice) return false;
  if (isAdminUser(user)) return true;
  const userId = user?._id || user?.id;
  if (!userId) return false;
  if (user?.userType === "organizer") {
    if (ORGANIZER_HIDDEN_KINDS.has(invoice.kind)) return false;
    return Boolean(invoice.companyOrganizer) && String(invoice.companyOrganizer) === String(userId);
  }
  // Guest app: the guest's own purchase invoices (ticket, service fee, cancel fee, storno).
  if (GUEST_HIDDEN_KINDS.has(invoice.kind)) return false;
  return Boolean(invoice.user) && String(invoice.user) === String(userId);
}

function canViewConfirmation(user, confirmation) {
  if (!confirmation) return false;
  if (isAdminUser(user)) return true;
  const userId = user?._id || user?.id;
  if (!userId) return false;

  // Buyer / app user who owns the confirmation.
  if (
    confirmation.customerUserId &&
    String(confirmation.customerUserId) === String(userId)
  ) {
    return true;
  }

  // Organizer who collected the payment.
  if (
    confirmation.organizerCompanyId &&
    String(confirmation.organizerCompanyId) === String(userId)
  ) {
    return true;
  }

  return false;
}

function redactInvoiceForRole(user, invoice) {
  if (!invoice) return null;
  if (isAdminUser(user)) return invoice;
  return canViewInvoice(user, invoice) ? invoice : null;
}

module.exports = {
  ORGANIZER_HIDDEN_KINDS,
  isAdminUser,
  canViewInvoice,
  canViewConfirmation,
  redactInvoiceForRole,
};
