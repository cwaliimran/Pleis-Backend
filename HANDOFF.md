# HANDOFF — Money flows v3, Phases 4 and 5 built locally (fiscal documents, refund email, Billko); Phase 6 (payouts) next

Written 8 Dec 2026. The workspace guide `/Users/ali/Documents/GitHub/Pleis/PLEIS-WORKSPACE.md` (loaded with every chat) holds the permanent rules, the local setup, the test accounts and the checks to run. Read it first, then this file, then the plan.

## 1. Current goal

Phase 4 of the money-flows plan: `tmp/v3/refundUpdate/plan/04-fiscal-documents-and-refund-email.md`.
Specs (Markdown in `tmp/v3/refundUpdate/plan/specs/`): Billko v3.5 §1.5, §5, §5.4, §8 (§8.6 refund email), §10.1, §10.3, §13; Monri v1.9 §6.6; Logging Schema v17 (`payment_confirmation_log`, `document_status`, `refund_number`, `refund_email_sent_at`). Requirement Set v13.13: P3 #5, #36, #37, #63, #64, #70, #71, #72, #73; P14 #6.

## 2. Done (all local, all uncommitted)

- **Phase 1** ledger v17 + transaction list (`01-…md` §8).
- **Phase 2** refunds (`02-refunds.md` §9): engine `backend/commonModules/paymentsIntegrations/refunds/` (refundEngine, refundSideEffects, refundEmail, refundRoutes, refundContext, refundItems, eventCancel, reservationCancel, lateCapture, mismatchedCapture), admin refund dialog + chargeback in `Pleis-Admin-Panel/sections/transactions/transaction-history-v2/`, reservation / event / order dialogs, staff + guest app states. Open items: `09-pending-by-phase.md` § Phase 2.
- **Phase 3** subscriptions (`03-subscriptions.md` §8): `backend/commonModules/subscriptions/company/` (record, pricing, payments with Monri web return, billing job, PSA, contract PDF), admin `sections/subscription/v35/`. 86/86 in `backend/scripts/verifySubscriptionFlows.js`. Old subscription code deleted (user-confirmed paths).
- Also: unpaid orders close at the venue's closing time (`menuItemsAndOrders/unpaidOrderClosingService.js`); ticketing service fee per Company `(rate × price + fixed) × (1 + VAT)` with `POST /app/ticketing-bookings/quote` used by the guest checkout.
- Rules not shown in the UI: `backend/commonModules/paymentsIntegrations/refunds/REFUND_RULES_REFERENCE.txt`.

What Phase 4 builds on (already there): `refundEmail.js` sends "Odluka o povratu sredstava" once per reverse row (`refund.emailSentAt` claim); `refundSideEffects.js` calls `issueCancellationConfirmation(…, { skipEmail: true })` on the closing refund only; `fiscalDocuments/HOW_IT_WORKS.md` describes confirmations, the sweeper and the worker.

## 3. Current state

- Uncommitted changes in all four repos (backend, admin panel, guest app, staff app). Guest app repo also has the user's unresolved iOS merge conflicts (`project.pbxproj`, `Podfile`, `Podfile.lock`) — not ours, leave them.
- Checks passing on 8 Dec: verifyMoneyFlowsV17 51/51, verifySubscriptionPricing, verifySubscriptionFlows 86/86, verifyPaymentRedesign; admin `tsc` clean.
- Processes: :4020 nodemon in the user's terminal on the **local** DB; admin :4003 in the user's terminal; the :4021 worker and the 4030 → 4020 forwarder were started by the previous chat and stop with it — restart them (commands in PLEIS-WORKSPACE.md). The cloudflared tunnel host changes on restart: ask the user for the new one and update `SUCCESS_URL` / `CANCEL_URL` in `.env.prodtest`.
- Local data: Staklenik organizer (pleistest@pleis.hr) has a paid monthly Ordering + Reservations subscription; ORD-P5LFZZ is a paid, unrefunded test order; QA clones are tagged with `qaTag`.

## 4. Phase 4 status (8 Dec 2026, local, uncommitted)

Built: see `tmp/v3/refundUpdate/plan/04-fiscal-documents-and-refund-email.md` §8. Checks: scratchpad `verifyPhase4.js` 29/29, `httpPhase4.js` 15/15 (Mailgun stubbed), verifyMoneyFlowsV17 51/51, verifyPaymentRedesign pass, admin `tsc` + eslint clean, guest app eslint clean.

Open before Phase 4 is closed:
1. **Run the migration on the local DB** (needs the user's OK: it drops a Mongo index): `NODE_ENV=dev node backend/scripts/migrateFiscalDocumentsPhase4.js --apply`. Dry run showed: drop old index, link 5 legacy cancellations, backfill 3 (RF-2026-000001, -000003, -000009), 7 purchase rows → GENERATED. Then rerun the reconciliation and a partial-then-closing refund to see two cancellation confirmations and the original CANCELLED only after the second.
2. Done 8 Dec: admin UI 12/12 headless, guest app Wallet documents + refunds on Pixel_10a (see `04-…md` "Verification"). Real Monri partial refund done (RF-2026-000019, PC-2026-00000026). Open: the refund email failed with Mailgun `Unauthorized` (`.env.prodtest` Mailgun key / base URL) — once fixed, press Send on RF-2026-000019 in the admin drawer and check the Mailgun id + delivery status.
3. Refund rows as their own Wallet list entries (pending item in `09-pending-by-phase.md`).

## 5. Next phase

Phase 5 Billko: `tmp/v3/refundUpdate/plan/05-billko.md` + its section of `09-pending-by-phase.md`. The refund email's attachment block and the reconciliation's "phase 5" items (ticket storno, cancel fee invoice) wait on it.


## 5. Phase 5 status (8 Dec 2026, local, uncommitted)

Built: see `tmp/v3/refundUpdate/plan/05-billko.md` §8. Checks: scratchpad `verifyPhase5.js` 51/51 (scratch DB `pleis-p5-verify`, Billko + Mailgun stubbed), verifyPhase4 29/29, verifyPaymentRedesign, verifyMoneyFlowsV17 51/51, verifySubscriptionFlows 86/86, admin `tsc` + eslint clean.
Live Billko test host 26/26 on 8 Dec (`livePhase5.js`, `BILLKO_STORNO_ENABLED=true` now in `.env.prodtest`). Waiting on the user: what to do with the four 100×-price subscription test invoices on Billko, the phase 4 migration `--apply`, the Mailgun key in `.env.prodtest`.

Phase 5 follow-ups done 8 Dec: ticketing invoice filters + `invoicePair` (12/12 on real Billko invoices), subscription invoice PDF on Subscription history, `organizerSnapshot` / `billingSnapshot` on ledger rows (5/5). Backfill script written, not applied (real customer data). **Rule from the user: every test uses only cwaliimran@gmail.com** (memory `test-email-only-cwaliimran`).
