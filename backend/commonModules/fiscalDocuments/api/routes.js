const express = require("express");
const auth = require("../../../middlewares/authMiddleware");
const {
  getConfirmationDocument,
  getInvoiceDocument,
} = require("./controller");
const { openConfirmationInApp } = require("./openAppRedirect");
const docs = require("./transactionDocuments");

const router = express.Router();
router.get("/open", openConfirmationInApp);
// Short-lived signed link: the token is the permission (Billko §10.2).
router.get("/signed", docs.serveSignedDocument);
router.use(auth);
router.get("/links/:type/:id", docs.createSignedLink);
router.get("/confirmations/:confirmationNumber", getConfirmationDocument);
router.get("/invoices/:id", getInvoiceDocument);
router.post("/confirmations/:confirmationNumber/resend", docs.resendConfirmation);
router.get("/by-transaction/:entryId", docs.getTransactionDocuments);
router.post("/refunds/:reverseEntryId/resend", docs.resendRefund);
router.post("/zip", docs.downloadZip);
router.get("/reconciliation", docs.getReconciliation);
router.post("/reconciliation/run", docs.runReconciliation);

module.exports = router;
