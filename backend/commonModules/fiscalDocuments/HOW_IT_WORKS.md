# Fiscal documents — how it is connected and how it works

This module issues two kinds of post-payment documents:

1. **Fiscal invoices** (Croatian fiscalization via Billko) for ticketing and organizer subscriptions.
2. **Payment confirmations** (internal PDF documents, not fiscalized) for ticketing, in-app ordering, and reservations.

Ticketing gets both: Billko fiscal invoices plus a Pleis payment confirmation that lists event, ticket types, and individual ticket IDs. Menu orders and reservations only get payment confirmations (Billko §5).

Live Billko fiscalization (ticketing invoices, subscription e-invoices, Phase C commission eRačun) requires `BILLKO_FISCALIZE_ENABLED=true`. When the flag is off, ticketing still gets a payment confirmation; Billko invoice create and invoice PDF emails are skipped.

It does **not** fiscalize menu orders or reservations. Those historically had Billko invoice helpers (`issueOrderingInvoices`, `issueReservationInvoices` in `jobs/documentService.js`); they are kept as unused helpers. Live jobs for those products only issue payment confirmations.

---

## Folder map

```
fiscalDocuments/
├── api/              HTTP routes, auth, document download, app deep-link
├── confirmation/     Payment confirmation numbering, HTML, email, storage
├── invoice/          Fiscal invoice HTML → PDF, Azure cache, email attachments
├── jobs/             Orchestrator: payment succeeded → invoice and/or confirmation
├── locales/          Croatian / English copy
├── models/           MongoDB collections
├── shared/           HTML token helpers used by both document types
├── templates/        HTML templates
└── scripts/          Offline verification (no Mongo / Monri / Billko)
```

### `api/`

HTTP surface for already-issued documents.

| File | Role |
| --- | --- |
| `routes.js` | Mounts `/open`, then auth, then confirmation + invoice GET. |
| `controller.js` | Loads a confirmation or invoice, checks access, returns JSON, HTML redirect, or PDF. |
| `access.js` | Admin can see everything. Organizers can see their own confirmations and non-`service_fee` invoices. Service-fee invoices are Pleis-only. |
| `openAppRedirect.js` | Builds `GET /app/open?id=PC-…`. The page tries the native app scheme (`com.pleis://wallet/…`) then falls back to store / web. Confirmation emails and HTML documents use this URL as “Open in the app”. |
| `mailgunWebhook.js` | `POST /api/v1/webhooks/mailgun/delivery` — maps delivered/bounced to `PaymentConfirmation.deliveryStatus`. |

Mounted at:

- App: `/api/v1/app/fiscal-documents` (and `/api/v1/app/open` for the deep-link page)
- Organizer: `/api/v1/organizer/fiscal-documents`
- Admin: `/api/v1/admin/fiscal-documents`

Authenticated endpoints:

- `GET /confirmations/:confirmationNumber` — redirect to stored PDF, or `?format=json` (detail + `openUrl` + `deliveryStatus` + `pdfAvailable`) / `?format=download`
- `GET /invoices/:id` — generated PDF download, or `?format=json`

### `jobs/`

`documentService.js` is the only orchestrator. The BullMQ worker (`backend/bullmq/workers/fiscalDocumentsWorker.js`) calls `handleSuccessfulPayment(job.data)` with `{ kind, orderId }`.

| `kind` | Handler | Output |
| --- | --- | --- |
| `ticketing_invoices` | `issueTicketingInvoices` | When `BILLKO_FISCALIZE_ENABLED=true`: two Billko invoices (Pleis service fee + organizer tickets) + PDF email. Always: payment confirmation PDF/email with event and ticket details. When fiscalize is off, Billko create + invoice emails are skipped; PC still runs. |
| `ordering_confirmation` | `issueOrderingConfirmation` | Payment confirmation PDF + covering email with PDF attached |
| `reservation_confirmation` | `issueReservationConfirmation` | Payment confirmation PDF + covering email with PDF attached; min-spend reservations also get a `PLS-…` voucher |
| `subscription_invoice` | `issueSubscriptionInvoice` | One Pleis Billko e-invoice for the organizer (skipped unless `BILLKO_FISCALIZE_ENABLED=true`) |
| `ticketing_storno` | `stornoTicketingInvoices` | Plans ticket storno; live Billko only if `BILLKO_STORNO_ENABLED=true`. Full → `/invoices/refund`; partial → create type-1 + referent pair (`refund_storno`). Fee kept by default. |

`applyBillkoCallback` is not a queue job. Billko’s webhook (`paymentsIntegrations/billko/billkoCallbackController.js`) calls it to update fiscalization numbers and then cache/email PDFs.

`ensureInvoice` is the idempotent Billko create path: reuse local row if it already has a `billkoId`, else look up remote invoices by order number + product unique-code prefix, else `createInvoice`. Live create / remote lookup only when `BILLKO_FISCALIZE_ENABLED=true` (exact match; same gate as commission Fiscalize).

### Live Billko fiscalize env gate

- `BILLKO_FISCALIZE_ENABLED` must be exactly `true` for **all** live Billko fiscalization writes: ticketing invoices (`ensureInvoice` / `createInvoice`), subscription e-invoices, and Phase C payout commission eRačun. Unset / any other value → skip those writes (ticketing still issues a payment confirmation; commission Fiscalize stays dry-run).
- Ticket invoice PDF emails are also skipped when the flag is off.
- Ticket storno remains separately gated by `BILLKO_STORNO_ENABLED` (exact `true`).
- Payment confirmations for ordering / reservation / ticketing are **not** gated by this flag.

### `confirmation/`

Internal payment receipts for ordering and reservations.

| File | Role |
| --- | --- |
| `generator.js` | Allocates `PC-YYYY-########`, writes `PaymentConfirmation`, renders HTML → PDF (Puppeteer), SHA-256 hashes the PDF, uploads PDF to Azure, emails Mailgun covering HTML with PDF attached. Also issues cancellation confirmations that mark the original `CANCELLED`. |
| `htmlRenderer.js` | Fills `templates/confirmation.html` and `templates/confirmation-email.html`. Strips voucher / cancellation blocks when unused. |
| `helpers.js` | Card last4/brand from Monri payload, SHA-256 of HTML/PDF, menu-order line mapping. |

Numbering uses `PaymentConfirmationSequence` with `_id = pc_<year>` (Zagreb calendar year).

### `invoice/`

Local PDF of a fiscalized Billko invoice. Billko fiscalizes; this module renders a customer-facing PDF.

| File | Role |
| --- | --- |
| `htmlRenderer.js` | Fills `templates/invoice.html` from `BillkoInvoice.rawResponse` + seller extras. |
| `htmlToPdf.js` | HTML → PDF via Puppeteer, or headless Chrome `--print-to-pdf`. Reused for confirmations. |
| `pdf.js` | Generate, Azure-cache, fetch for download, email ticketing PDFs once both ticket + fee invoices exist (billing email first). Download/email always generate a locale-correct PDF; Azure cache is a fallback store, not the source of truth for language. |
| `subscriptionBuilder.js` | Builds the Billko payload for organizer subscription e-invoices (seller = Pleis). |

### `models/`

| Model | Collection purpose |
| --- | --- |
| `BillkoInvoice` | One row per `(orderNumber, kind)`. Stores Billko ids, fiscalization number (JIR), fiscal protection code (ZKI), status, product snapshot in `rawResponse`, PDF Azure keys. |
| `PaymentConfirmation` | One issued confirmation per `(orderId, module)` plus optional cancellation row (`cancelsConfirmationId`). Tracks `deliveryStatus` and optional `customerUserId` for app open. |
| `PaymentConfirmationSequence` | Yearly counter for `PC-YYYY-########`. |

Invoice `kind` values: `service_fee`, `tickets`, `menu_items`, `reservation`, `subscription`, `commission`, `refund_storno`.  
Sellers: `pleis` (Pleis API key) or `organizer` (organizer Billko key).

### `locales/`

`en.js` / `hr.js` hold all user-facing strings (document labels, email subjects, invoice PDF labels). `index.js` resolves the user’s language (`hr` default) and formats payment-method labels.

### `templates/`

Mustache-style `{{TOKEN}}` HTML:

- `invoice.html` — fiscal invoice PDF source
- `invoice-email.html` — Mailgun covering HTML for ticketing invoice PDFs
- `confirmation.html` — confirmation document (PDF source; optional `data-block="voucher"` / `data-block="cancellation"`)
- `confirmation-email.html` — Mailgun covering HTML for confirmations (PDF attached)

### `shared/`

`html.js`: Europe/Zagreb date formatting, HTML escaping, token replacement. Used by both invoice and confirmation renderers.

### `scripts/`

`verifyPaymentRedesign.js` — in-process checks and HTML previews under `tmp/payment-confirmation-previews/`. No Mongo, Monri, or Billko HTTP.

---

## How a payment becomes a document

Timing (aligned with Billko v3.5 §1.3 for every module):

| Kind | When enqueued |
| --- | --- |
| `ticketing_invoices` | Ticket order `paymentStatus=paid` **and** total > 0 (ticketing finalizer + payment webhook, `fiscalTiming.maybeEnqueueTicketingDocuments`). Payment confirmation + service fee invoice + ticket invoice. Free / zero-amount orders skipped. JobId = once per order. The first staff check-in queues it again as a fallback for orders paid before this rule (idempotent). |
| `ordering_confirmation` | Menu order `paymentStatus=paid` **and** settled amount > 0 (card/cash due **or** reservation voucher spend). Payment confirmation only — no Billko. Voucher is a payment method, not a discount / not a free order. |
| `reservation_confirmation` | Reservation `paymentStatus=paid` **and** amount > 0 (reservation finalizer, webhook, test-pay). Payment confirmation only — no Billko; voucher block on PDF for min-spend. Issued **at reservation payment**, not when the voucher is later spent on ordering. Free / €0: plain email only. |
| `subscription_invoice` | At subscription payment (unchanged). |

### Plain confirmation emails (non-fiscal, free / €0 only)

Free / zero-amount bookings that **skip** the fiscal queue still get a plain Mailgun confirmation (no Billko invoice, no Payment Confirmation PDF, no fiscal wording):

| Product | When sent |
| --- | --- |
| Free tickets (`orderPricing.total === 0`, `paymentStatus=paid`) | After successful booking create (ticketing controller post-commit) |
| €0 menu orders | At `placeOrder` after commit |
| Free reservations (`amount === 0`, `status=confirmed`) | After create (app/staff) or when organizer/staff sets status to `confirmed` |

Idempotent via `plainConfirmationEmailSentAt` (menu/reservation) or `meta.plainConfirmationEmailSentAt` (ticketing). Helper: `helperUtils/plainConfirmationEmailService.js` — reuses the paid `confirmation-email.html` shell (no PDF / no fiscal wording).

```
Enqueue trigger (check-in / payment / subscription pay)
        │
        ▼
enqueueFiscalDocument({ kind, orderId })     backend/bullmq/queues.js
        │  jobId = `${kind}-${orderId}`  (idempotent enqueue)
        ▼
BullMQ queue "fiscal-documents"  (8 attempts, exponential backoff)
        │
        ▼
fiscalDocumentsWorker
        │
        ▼
jobs/documentService.handleSuccessfulPayment
        │
        ├── ticketing_invoices      → Billko (Pleis fee + organizer tickets) → PDF email
        ├── subscription_invoice    → Billko (Pleis e-invoice to organizer)
        ├── ordering_confirmation   → PaymentConfirmation PDF + covering email
        └── reservation_confirmation→ PaymentConfirmation PDF + covering email (+ voucher if min-spend)
```

Enqueue sources:

- Ticket payment (`fiscalTiming.maybeEnqueueTicketingDocuments`); staff event check-in / bulk-checkin as a fallback (`fiscalTiming.enqueueTicketingInvoicesOnScan`)
- Menu payment: finalizer + webhook + admin/staff when `paymentStatus` becomes paid (`fiscalTiming.maybeEnqueueOrderingConfirmation`)
- Reservation payment: finalizer + webhook + test-pay (`fiscalTiming.maybeEnqueueReservationConfirmation`)
- `paymentsWebhook` for subscription, ordering, and reservation (ticketing still deferred to scan)
- Dummy-charge subscription finalizer; admin test-pay helpers
- `admin/ticketing/testPayTicketingOrder.js` (payment only; ticketing fiscal not at pay)
- `admin/reservation/testPayUserReservation.js` (payment → confirmation via finalizer)

Mapping from order type:

| Order type | Job kind | Document |
| --- | --- | --- |
| `ticketingbookings` | `ticketing_invoices` | Fiscal invoices + payment confirmation at payment |
| `menuorders` | `ordering_confirmation` | Payment confirmation (PDF) at payment |
| `userreservations` | `reservation_confirmation` | Payment confirmation (PDF) at payment; free/€0 never |
| `subscription` | `subscription_invoice` | Fiscal e-invoice |

---

## Ticketing invoice flow

1. Load paid `TicketingOrders` + bookings + billing + organizer + event.
2. If `BILLKO_FISCALIZE_ENABLED` is not exactly `true`, skip Billko invoice create + invoice PDF email (log: `fiscalize disabled — skipping ticketing invoices`) and continue at step 6.
3. If Pleis collected a service fee (`orderPricing.taxAmount`), create a `service_fee` invoice on **Pleis** Billko (`FEE-…` unique codes).
4. Create a `tickets` invoice on the **organizer** Billko account (`TCK-…` unique codes), with the commercial-agent attribution note on each product and at invoice level (`Stavka zaračunata u ime i za račun Organizatora: …`).
5. Persist each as `BillkoInvoice`, generate HTML → PDF, upload to Azure. When the tickets invoice exists, email both PDFs once (`pdfEmailedAt`).
6. Issue a `TICKETING` payment confirmation (event title/schedule/venue, ticket types, `TBK-…` IDs, service fee) and email the covering message with PDF attached.
7. Later Billko callbacks update `fiscalizationNumber` / `fiscalProtectionCode` / status via `applyBillkoCallback` and may retry PDF store + email (invoice emails still require `BILLKO_FISCALIZE_ENABLED=true`).

Refunds: Monri refund handler issues a cancellation confirmation when a `PaymentConfirmation` exists (marks original `CANCELLED`, cancels min-spend voucher), and calls `stornoTicketingInvoices` for ticketing orders.

### Ticket storno env gate

- `BILLKO_STORNO_ENABLED` must be exactly `true` for live Billko calls. Unset / any other value → dry-run (`executed: false`, `reason: live_billko_storno_disabled`) with a planned mode per invoice.
- Monri live card refunds are separately gated by `MONRI_LIVE_REFUND_ENABLED` (also default off).
- Full ticket refund amount (≥ ticket invoice amount, or amount omitted) → `POST /invoices/refund` on the organizer ticket invoice; original row marked `refunded`.
- Partial amount → `createInvoice` with `transactionType: 1`, `referentDocumentNumber` + `referentDocumentDT`, persisted as `kind: refund_storno` (`{orderNumber}-RST-{n}`). Service fee invoices are never cancelled by default (Billko §4.5).

### Mailgun delivery webhook

`POST /api/v1/webhooks/mailgun/delivery` maps Mailgun `delivered` / `bounced|failed` events onto `PaymentConfirmation.deliveryStatus`. Auth: HMAC signature (`MAILGUN_WEBHOOK_SIGNING_KEY` or `MAILGUN_API_KEY`) and/or `x-mailgun-webhook-secret` matching `MAILGUN_WEBHOOK_SECRET`. Matching prefers `emailMessageId` (stored from Mailgun send `id`), then `confirmationNumber` (+ recipient). Updates are idempotent; bounce never deletes the confirmation. Unmatched ids are tried against confirmation resends (`resends.messageId`) and the refund email of a reverse row (`refund.emailMessageId`, `refund.emailResends.messageId` → `refund.emailDeliveryStatus`); a late `delivered` never overrides `bounced`.

### Phase 4 additions (2026-12-08)

- **Cancellation confirmation per refund**: `issueCancellationConfirmation(original, { reverseEntryId, amountCents, items, closes })` — one per reverse row (unique index `order_cancel_reverse_unique`), lists the refunded items or "Refunded amount", original CANCELLED only when `closes`. Never emailed.
- **Resend**: `POST …/fiscal-documents/confirmations/:number/resend` (admin, or the guest in the app) and `POST …/fiscal-documents/refunds/:reverseEntryId/resend`. Logged on the record and in `DocumentAuditLog`; the first send's `emailSentAt` is kept; 60 s guard.
- **Documents of a transaction**: `GET …/fiscal-documents/by-transaction/:id` (ledger id, reverse row id or order id) → documents + refunds, scoped per role (`api/transactionDocuments.js`).
- **Signed links**: `GET …/fiscal-documents/links/:type/:id` → 5-minute URL to `GET …/fiscal-documents/signed?token=…` (PDF inline). Used by the guest app.
- **ZIP**: `POST …/fiscal-documents/zip { entryIds, filters }` (admin / organizer, max 50), with `manifest.txt`.
- **document_status**: `documentStatus.js`, set from the job outcome, the sweeper and the refund side effect.
- **Reconciliation**: `GET|POST …/fiscal-documents/reconciliation[/run]` (admin).

---

## Ordering / reservation confirmation flow

1. Load paid menu order or reservation; skip if not paid (or reservation amount ≤ 0).
2. Resolve organizer legal party (`getOrganizerParty`), customer name/email, locale, card snapshot from `MonriTransaction`.
3. Reservations with `minimumSpendOnLocation` add a `PLS-XXXX-XXXX-XXXX` voucher and a zero-priced option line plus a prepayment line.
4. `issuePaymentConfirmation`:
   - Reuse existing confirmation for the same order + module if present (finish PDF store / email if incomplete).
   - Else allocate `PC-YYYY-########`, save the Mongo row, render HTML → PDF, hash PDF bytes, upload Azure, email covering message with PDF attached.
5. Customer gets Mailgun covering HTML + PDF attachment. Authenticated clients can open `/fiscal-documents/confirmations/:confirmationNumber` (redirects to Azure PDF). Emails also link `/app/open?id=…` to jump into the app wallet.

Cancellation confirmations (`issueCancellationConfirmation`) allocate a new PC number, point `cancelsConfirmationId` at the original, mark the original `CANCELLED`, and set reservation `voucher.status` to `cancelled` when a voucher exists.

---

## How the pieces call each other

```
api/controller
  ├── models/PaymentConfirmation, models/BillkoInvoice
  ├── api/access
  └── invoice/pdf.fetchInvoicePdf / storeInvoicePdfIfAvailable

confirmation/generator
  ├── models/PaymentConfirmation + PaymentConfirmationSequence
  ├── confirmation/htmlRenderer → templates/confirmation*.html + locales + shared/html
  ├── confirmation/helpers
  ├── api/openAppRedirect.buildConfirmationOpenUrl
  ├── Azure upload
  └── Mailgun

invoice/pdf
  ├── invoice/htmlRenderer → templates/invoice.html + locales + shared/html
  ├── invoice/htmlToPdf
  ├── Azure upload
  └── Mailgun (ticketing PDFs)

jobs/documentService
  ├── confirmation/generator          (ordering + reservation)
  ├── invoice/pdf + invoice/subscriptionBuilder
  ├── models/BillkoInvoice
  └── paymentsIntegrations/billko/*   (client, credentials, invoice builder, tax labels)
```

Outside this folder, the module is a dependency of:

- `backend/bullmq/` — queue + worker
- `backend/commonModules/paymentsIntegrations/billko/` — fiscalization API and callback
- `backend/commonModules/paymentsIntegrations/monri/` — refund → cancellation confirmation
- Payment finalizers / webhook — enqueue jobs
- `backend/commonModules/paymentsIntegrations/ledger/` — Phase A capture ledger + Phase B statement lifecycle + Phase C Fiscalize / off-app + Imperial Lake B2B document routes. Admin routes under `/api/v1/admin/payouts` (alias `/api/v1/admin/payout-statements`): statements (generate / list / get / pain.001 / confirm / cancel), `POST /fiscalize` + `GET /fiscalize/runs`, off-app batches (generate / list / get / confirm / cancel), `GET /billko/status|incoming|outgoing`, `GET /billko/documents/:id`, `POST /billko/documents/:id/report-payment`. Env: `PLEIS_NAME`, `PLEIS_OIB`, `PLEIS_LOCKED_IBAN`, `PLEIS_OPERATING_IBAN`, address fields, optional tip/ordering/ticketing commission rates, `BILLKO_FISCALIZE_ENABLED` (gates **all** live Billko fiscalization: ticketing invoices, subscription e-invoices, and commission eRačun; default off), `BILLKO_LAKE_ENABLED` + `BILLKO_LAKE_API_KEY` or username/password (Imperial Lake payment reporting).

---

## Locales and storage

- Default locale is **hr**. User `language` is mapped in `locales/index.js`.
- Confirmation PDF is stored on Azure; the Mongo row keeps `pdfFileUrl` + `documentHash` (SHA-256 of PDF bytes).
- Confirmation email delivery is tracked with `deliveryStatus` (`pending` → `sent` when Mailgun accepts; `delivered` / `bounced` via `POST /webhooks/mailgun/delivery`). `emailMessageId` is stored on send for webhook matching. `emailSentAt` keeps send idempotent — regenerating the PDF does not resend unless `forceResend` is set.
- Invoice PDFs are generated locally from stored Billko product/billing snapshots. Azure `pdfFileUrl` is a cache; downloads regenerate so language matches the buyer.
- Billko invoices store `fiscalizationNumber` (JIR) and `fiscalProtectionCode` (ZKI) when Billko returns them; the invoice PDF shows ZKI only when present.
- Ticket types store `taxRateLabel` (`Tg0`–`Tg4`). Invoice products prefer that label; percent→label remains a fallback for legacy rows. Publish/sell requires a resolvable label.
- Ticketing service fee uses DOC formula: `min(base, 30 EUR) + 8% of item` in integer cents (see `backend/config/CONSTANTS.js`). Original 6% flat rate is kept commented for restore.

---

## Quick verification

```bash
node backend/commonModules/fiscalDocuments/scripts/verifyPaymentRedesign.js
```

Writes HTML previews to `tmp/payment-confirmation-previews/` and asserts wiring (job kinds, enqueue sites, template tokens, ZKI, deliveryStatus, tax labels, Billko storno env gate, partial storno path, Mailgun delivery webhook).

## Phase 5 additions (Billko documents of a refund)

- After Monri approves a refund, side effect `billko` runs `jobs/refundDocuments.js#issueRefundDocument`:
  ticket storno (`POST /invoices/refund`, organizer key) when the refund covers the whole ticket invoice,
  otherwise a correction (`transactionType 1` + referent pair); cancel fee invoice (PLEIS key, `FEE-CANCEL`)
  for a guest-cancelled reservation with `guest_retained_cents`; subscription refund invoice. The service
  fee invoice is never cancelled.
- orderNumber of every refund document = the reverse ledger row id. Before creating, the local row and
  then Billko (`GET /invoices?orderNumber=`) are checked, so a retry never issues a second document.
- The reverse row stores `refund.billkoInvoiceId / billkoInvoiceNumber / billkoKind`; the invoice row
  stores `reverseEntryId`, `cancelsInvoiceId`, `invoiceRole`, `transactionType`.
- The refund email attaches the fiscalized PDF. If Billko fails, the email waits
  (`sideEffects.emailWaitingSince`, at most 6 failures or 24 h) and the document sweeper re-runs the
  refund's side effects; after that it goes without the attachment and reconciliation reports the gap.
- Gates: storno / correction / refund invoice need `BILLKO_FISCALIZE_ENABLED` and `BILLKO_STORNO_ENABLED`;
  the cancel fee invoice needs `BILLKO_FISCALIZE_ENABLED`. With a gate off the effect records `skipped`.
- Ticket invoices are issued at payment; a ticket refunded before the invoice was issued (technical error) is left off it.
- Billko API shapes seen on the test host (8 Dec 2026): dates are ISO 8601 with offset both ways
  (`formatBillkoDate`); `GET /invoices?orderNumber=` is camelCase with lines in `invoiceProducts` and
  `transactionType` "Sale" / "Refund"; `GET /invoices/{id}` is PascalCase (`Base64Content`,
  `DateAndTimeOfIssue`); `/invoices/refund` keeps the original's orderNumber and sets `referentInvoiceId`.
