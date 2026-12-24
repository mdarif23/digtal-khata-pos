# Phase 11.1 · Cash management and customers

15 December 2026 · Internal pilot · Connected cloud API only · Off by default

The [Windows register](phase-09-windows-pilot.md) and [Android checkout](phase-10-2-android-checkout.md) can open and close a drawer, record cash movements, create a customer and collect cash on an existing invoice. The web POS retains its register dialog. All three clients use the same register, customer and payment records.

## Enable a test register

1. Start with an isolated, migrated cloud test database. Apply [native-register-pilot.sql](../../apps/api/drafts/native-register-pilot.sql) manually. This optional receipt table is outside the normal migration sequence.
2. Enable installed-device enrollment with `EZPOS_NATIVE_ENROLLMENT=true`. Use `EZPOS_WINDOWS_PILOT=true` for Windows or both `EZPOS_ANDROID_READS=true` and `EZPOS_ANDROID_CHECKOUT=true` for Android. Bind a separate terminal to each installation.
3. Set the required family flags below to `true` on the test API. Restart it, then sign in again. Any enabled family activates the new shift controls. The API declines this pilot when shop synchronization is enabled.
4. Use an active operator with full access, `pos.view`, `cash_register.view` and the relevant rights below. Start with an empty basket and resolve pending payments. Use the register control on Windows or **Cash and customers** on Android.

| Operation | Family flag | Additional permission | Required check |
|---|---|---|---|
| Open | Any enabled family | `cash_register.open` | Select an available drawer and enter the opening float. |
| Cash in or cash out | `EZPOS_NATIVE_CASH` | `cash_movement.create` | Enter a positive amount and a reason. Use the staffed web workflow if manager approval is required. |
| Create customer | `EZPOS_NATIVE_CUSTOMERS` | `customers.view`, `customers.create` | Enter name and phone. Check an existing exact phone match before proceeding. |
| Collect due | `EZPOS_NATIVE_COLLECTIONS` | `customers.view`, `customers.view_ledger`, `customers.edit` | Search by invoice, name or phone. Verify customer, branch and balance. Accept exact cash up to the displayed balance on one completed invoice. |
| Close | Any enabled family | `cash_register.close` | Reconcile outstanding offline baskets first. Count the cash. Blind counts hide the expected value until close. |

After opening, each write locks and checks the original cashier's open shift, terminal, business and location. Collection locks the invoice and checks that the balance still matches. A changed balance requires a fresh review. The payment, drawer posting, audit event and operation receipt commit together. A collection settles debt without posting a second sale or stock movement.

## Interrupted operations and rollback

The device records a pending UUID locally before sending. Recovery metadata excludes contact details and movement reasons. If the response is missing, leave the local data intact, reconnect to the same API and sign in as the original operator on the original installation and terminal. Check the pending action before moving cash or starting another payment.

- A committed action returns the original receipt. Compare the operation reference, amount and balance or closing difference.
- If the server has no record, the check records a cancellation under the same lock. This prevents a delayed original request from posting. Verify the physical drawer and current balance before making a new entry.
- If the identity or receipt fails verification, keep the pending record and investigate with its reference. Do not reset the device or switch destinations.

For rollback, turn off the affected family flag on the API and refresh the clients. Turning all three off restores the earlier shift controls after outstanding actions are resolved. Keep the platform and enrollment settings, signing secret, receipt table and recovery endpoint available until reconciliation finishes. The pilot provides no shop-local replication or disconnected delivery for these actions. [Existing offline cash checkout](phase-10-3-android-offline.md) has separate limits and recovery.

## Verification

The packaged Windows pilot and Android API 36 emulator each opened at BDT 100, added 10, removed 5, created a customer and collected 40 on a BDT 60 invoice. The expected drawer was BDT 145, counted cash was 144 and the difference was −1. The invoice had BDT 20 remaining. On Windows the test interrupted the payment response after commit and recovered it across reload with one drawer posting.

The [device integration suite](../../apps/api/src/test/deviceSessions.integration.test.ts) checks web drawer and ledger readback, competing collections, duplicate requests, delayed delivery, wrong shift ownership, manager approval, blind counting and recovery after disabling flags. The [packaged Windows scenario](../../apps/web-pos/e2e/register-operations-pilot.spec.ts) covers the complete cashier workflow.

This evidence covers test data and an emulator. Physical Android hardware, shop replication, disconnected register operations and the later cross-client reporting checks remain outside this release.
