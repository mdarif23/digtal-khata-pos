# Phase 10.3 · Android SQLite offline cash checkout

15 December 2026 · Internal software pilot · Off by default

See [Phase 10.4](phase-10-4-android-counter.md) for connected Windows handoff and scanner pairing. This report covers the offline pilot.

An approved Android register can take cash during an API outage for a **specific basket reserved while online**. Each reservation covers one sale at the reviewed price and quantities. Arbitrary offline catalog checkout, new shifts, credit, electronic payment, manual discounts, price overrides and handoff between tills are outside this pilot. Connected checkout continues through [Phase 10.2](phase-10-2-android-checkout.md).

## Limits and authority

The [approved policy](checkout-ownership.md) applies to named owners, managers and cashiers on bound terminals. Only BDT walk-in cash sales of whole, untracked base units qualify. Weighted, bundled, tracked, converted and disallowed products are excluded.

| Check | Pilot rule |
|---|---|
| Basket | At most BDT 2,000 including tax. Each basket uses one unique operation key. |
| Device | At most BDT 10,000 across outstanding reservations and unconfirmed receipts. |
| Branch | At most BDT 20,000 across all participating phones. |
| Time | Up to four hours from verification. Business midnight, shift closure, assignment, access, approval, allocation or subscription expiry can end eligibility earlier. |
| Stock | Reserve the exact units after other channel commitments. No unallocated sales or negative stock. |

The cloud API is the only issuer. A paired shop API can still run its connected register. Issuing independent disconnected allowances at both servers would allow the same branch budget to be spent twice. Windows disconnected selling remains off under the [Windows pilot hold](phase-09-windows-pilot.md).

## Enable only in an isolated pilot

1. Follow the [Android setup](phase-10-android-reader.md) and [connected register guide](phase-10-2-android-checkout.md) with a disposable cloud database, a fixed API origin and a test business. Enable `EZPOS_NATIVE_ENROLLMENT=true`, `EZPOS_ANDROID_READS=true` and `EZPOS_ANDROID_CHECKOUT=true`. Bind the terminal and verify a connected shift.
2. Apply the [optional SQL draft](../../ezPosBackend/drafts/android-offline-pilot.sql) to the isolated pilot database after its regular migrations. This adds approval, cancellation and grant records and protects outstanding units and shift closure. It is outside automatic migrations. Keep production unchanged.
3. A trusted pilot administrator must record a specific authorization in `android_offline_approvals`. Match `business_id`, `location_id`, `terminal_id`, `user_id` and `installation_id` to the verified assignment. Record the approving manager or owner in `approved_by` and an explicit end time in `valid_until`. The installed session label contains `ezPos android` followed by the installation UUID. Never copy tokens or installation keys. There is no general self-approval screen.
4. Set `EZPOS_ANDROID_OFFLINE=true` on the pilot cloud API and restart it. Reconnect the approved phone to refresh the register. A missing approval or schema leaves the connected flow available without a reservation button.

## Cashier procedure

1. Open the assigned drawer online. Build a walk-in basket with base units and tap **Reserve one offline basket**. Check the items, BDT total, key and expiry under **Offline baskets**. Each additional reservation reduces available value and stock.
2. During an outage select an unused basket, tap **Take cash**, enter the actual tender or use **Exact cash**, verify change and tap **Save offline payment** once. Confirm the saved entry and pending total before leaving the screen. A pending receipt already represents collected cash. **Never collect it again.**
3. Keep the register in the foreground after reconnecting. Pending work retries every 15 seconds. **Sync now** also retries immediately. The phone sends payments in SQLite commit order. It saves the returned invoice locally before acknowledging it. A lost acknowledgement only retries the acknowledgement. Check for **Confirmed** and the invoice number for each payment.
4. Select **Return unused basket** for every remaining unused reservation, including expired ones. This immediately prevents selling it on the phone. Keep syncing until the server releases it. A pending count of zero alone does not account for unused baskets. Verify both counts are zero before closing and reconcile physical cash with the register.

## Recovery and rollback

- The [SQLite journal](../../ezPosMobile/src/platform/allowances.ts) records the reservation request before sending it. If the reply is lost, the [API](../../ezPosBackend/src/modules/auth/androidOffline.ts) returns the original grant without extending its deadline or records a cancellation that blocks late delivery. No new price or allowance is substituted.
- A single immediate SQLite transaction consumes the units and integer poisha allowance and saves the payment and pending state. Insufficient storage, an invalid clock or missing access blocks new sales. A cold process requires online time and shift verification before new payments. It can recover saved payments with a valid cached session. Otherwise sign back in on the original installation with the same account, branch, terminal and server.
- A payment recorded before expiry can upload later. The server checks the original scope and reviewed basket. Stock debit, sale, accounting and grant posting share one transaction. Expiry, logout and process restart never free outstanding allocations. The server protects the open drawer while receipts or unused reservations remain unresolved.
- For a pricing conflict, failed verification or unexpected receipt, keep the key, cash and original device for manager reconciliation. Review the recorded basket, sale and shift on the original server before retrying. Never clear app data, overwrite a payment, replace the terminal or release disputed stock. Freeze a missing device and quarantine any unproven allocation.
- To pause new reservations, switch off only `EZPOS_ANDROID_OFFLINE` and restart the API. Already issued grants may still be usable on disconnected phones until expiry. Keep the other access flags, schema, assignments and original shifts available for recovery. Reconcile and return outstanding grants before retiring the pilot. Do not remove the draft tables to roll back.

## Verification on 15 December 2026

The Android 36 emulator used Expo Go with exported JavaScript and a disposable PostgreSQL API. Two separately reserved BDT 10 baskets were paid in airplane mode. The phone showed two pending keys and BDT 20. After a force-stop, the emulator needed network access to reload the Expo bundle. The API remained unreachable during restart. SQLite restored both original keys. With Wi-Fi disabled, restoring the API over emulated mobile data triggered automatic upload. PostgreSQL held two distinct invoices, one per key. The register showed zero pending, BDT 20 counted and zero variance.

The emulator run exposed reservation-order replay. The final journal orders by committed payment and has a regression test for reverse reservation order. The final recovery endpoint, approval visibility and retry refinements were checked in automated tests. A physical phone, signed APK, completely disconnected standalone cold launch and a real cellular or shop deployment remain unverified.

| Check | Result |
|---|---|
| [Android SQLite tests](../../ezPosMobile/test/allowances.test.mjs) and existing mobile tests | 23 passed, including five abrupt process exits, storage denial, clock rollback, mismatched receipts, scope changes and lost replies |
| [Windows journal](../../ezPosDesktop/test/journal.test.cjs) and [cross-platform checks](../../scripts/allowance-conformance.test.mjs) | 6 desktop and 4 shared checks passed |
| [Backend integration](../../ezPosBackend/src/test/deviceSessions.integration.test.ts) | 82 passed across installed sessions, offline terminals, registers, multiple tills, terminal controls and sale intents. The optional draft was installed. Concurrent requests for the final branch allowance produced one winner. |
| Existing web POS | 669 unit tests, 43 browser checks and a separate two-process checkout race passed |
| Builds | Mobile, backend and POS TypeScript checks, workspace boundaries and Android Hermes export passed |

Run the following from the repository root after installing the separate pilot dependencies. The desktop test builds the journal used by the shared checks.

```powershell
npm run check --prefix ezPosMobile
npm test --prefix ezPosMobile
npm test --prefix ezPosDesktop
node --experimental-strip-types --test scripts/allowance-conformance.test.mjs
node scripts/check-boundaries.mjs
```

For backend integration use only an isolated `ezpos_test` database with the draft installed. Check that the Android grant test ran rather than skipping. The pilot does not authorize a production deployment or start Phase 10.4.
