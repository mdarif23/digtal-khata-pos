# Phase 10.2 · Independent Android checkout

15 December 2026 · Internal software pilot · Production rollout on hold

For reserved offline cash and reconnection recovery, see [Phase 10.3](phase-10-3-android-offline.md). This report covers the connected register.

An owner can provision a phone, open a shift, take a connected cash payment, issue a receipt, count the drawer and check the dashboard. The [React Native register](../../ezPosMobile/src/features/Register.tsx) uses the [installed-session client](../../ezPosMobile/src/platform/client.ts), a [local SQLite journal](../../ezPosMobile/src/platform/cash.ts) and the [Android checkout API](../../ezPosBackend/src/modules/auth/androidCheckout.ts). No new PostgreSQL migration is required. Existing web checkout and Windows installation controls remain separate.

## Pilot setup

1. Follow the [Android build instructions](phase-10-android-reader.md). Use a test business, an active physical or omnichannel branch and the matching API. Keep the server origin fixed. Use HTTPS for standalone builds.
2. On the isolated API set `EZPOS_NATIVE_ENROLLMENT=true`, `EZPOS_ANDROID_READS=true` and `EZPOS_ANDROID_CHECKOUT=true`. Restart that API. All three switches default to off. A reporting session cannot take payment. An online-only shop retains its order view.
3. Sign in, select **Phone register** under the correct branch and choose one of the options below. An operator who needs reports only can select **Overview**.
   - **Use my phone as a till** lets an owner create a dedicated terminal and cash register under the subscription limit. Reusing the same installation looks up its current assignment. Setup uses the existing provisioning services in separate transactions. If interrupted, retry on that phone and inspect Hardware settings before creating any replacement.
   - **Use assigned till** lets a cashier enter the terminal ID and the single-use station code issued by a manager. Subsequent sign-ins on the same installation only need the assigned ID. Never take over an active browser or Windows station. Cashiers need POS view and sale access, product access and register view, open and close permissions. Customer selection also requires customer view access.
4. Choose an available drawer. Enter opening cash on the number pad and tap **Open register**. Only operate one shift at a time on this phone. The terminal ID appears beside the branch. The **বাংলা** button changes the register labels and shared receipt text. Some server messages and the reporting screen remain in English.

## Connected sale and close

- Search by name, SKU or barcode, browse, or use **Scan barcode**. A scan looks up the product. Tap the displayed piece or package to add it. Repeated camera frames cannot add lines automatically. Use the basket to adjust quantities. Tablet widths of 720 logical pixels or more show products and basket side by side.
- Choose a customer or continue as a walk-in. **Get server quote** uses current shop pricing, supported automatic discounts and tax rules. Check the quantities, selling units, VAT and total. A change to the basket requires a new quote. Manual discounts, price overrides, tracked items, partial, credit and electronic payments are outside this pilot.
- Use **Exact cash** or enter the received amount. Verify change and confirm once. A successful server response produces a paid receipt. **Share receipt** opens Android's share sheet. Sharing and reopening the last receipt never resubmit the sale. Customer contact details and access credentials are omitted from the shared text.
- Empty the basket before closing. Select **Close shift**, count the physical cash and confirm. The server applies the existing blind-count policy. Review the resulting difference, then **Refresh totals** and select **Dashboard** to compare the updated sales. Sign out before handing the device to another operator.

## Recovery and fallback

The server signs the branch, operator, installation, terminal, shift, selected customer, lines, total and operation key. A quote expires after five minutes. The existing [sale transaction](../../ezPosBackend/src/modules/sales/sales.service.ts) checks for a committed operation before checking expiry. New charges revalidate the reviewed price, base quantities, total, stock and open shift. A replay of the original payment retrieves the original invoice.

SQLite stores the exact proof and cash received before sending. Only one unresolved tender can exist on this installation. The accepted receipt replaces the pending record in one statement. Local receipts and drafts are sensitive business records without separate database encryption. Protect the device. Credentials use SecureStore.

| Situation | Operator action |
|---|---|
| Connection lost or app stopped during payment | Keep the cash separate. Reconnect to the same server, sign in as the original cashier on the original phone and use **Retry same payment**. Do not collect cash again. |
| Server confirms an expired quote with no matching sale | Reconcile any cash already received. Rebuild and review the basket before taking another payment. |
| Access revoked, station moved or result uncertain | Preserve the phone and its app data. Give a manager the operation key for reconciliation with the original server. Do not switch tills or clear application data. |
| Storage error | Stop taking cash. Resolve the storage problem and verify any pending operation before continuing. |
| Lost opening or closing response | Refresh the register and inspect the recorded shift before repeating the action. |
| Sharing cancelled | Reopen **Last receipt**. Verify the invoice number before sharing. |

Unpaid baskets are in memory and may be lost on backgrounding or restart. The journal is for interrupted online payments. Disconnected selling, background posting and inter-till handoff remain outside Phase 10.2.

To pause rollout, reconcile pending operations and close all open shifts first. Then disable `EZPOS_ANDROID_CHECKOUT` and restart the API. Existing checkout sessions will lose access, including to recovery. Preserve the original server and phone. If needed, restore the switch in a controlled environment for supervised reconciliation. Android reader access has its own switch.

## Verification

The test used disposable PostgreSQL data and an Android 36 emulator running an exported Expo Go bundle. No real cash, production devices or external share destinations were used.

| Check | Observed result |
|---|---|
| Phone-only shift | BDT 100 opening cash, one six-piece box for 55 and one piece for 10, named customer, 70 tendered, 5 change. Closing count 165, zero difference. Net sales rose from 40 to 105. |
| Receipt | Bangla receipt opened in the Android share sheet. Cancelling returned to the register with the saved invoice available. |
| Interrupted payment | The test API withheld a successful response after commit. The app was force-stopped. After restart the original pending key recovered the receipt. PostgreSQL held one row for that key. |
| Tablet-sized emulator | 840 logical pixels wide. Catalog and basket appeared side by side. A second shift closed at 65 with zero difference. |
| [Mobile tests](../../ezPosMobile/test/register.test.mjs) | 10 passed across the reader and register suites, including database reopen, scope mismatch, invalid responses and failed storage writes. |
| [Backend tests](../../ezPosBackend/src/test/deviceSessions.integration.test.ts) | 33 passed across device sessions, cash registers and sale intents. Includes concurrent replay, a different terminal, changed pricing and pack size, tampered quotes, access gates and expiry. |
| Web POS | 669 unit tests, 43 browser checks and one checkout concurrency test across two API processes passed. |
| Build | Backend, POS and mobile TypeScript checks and an Android Hermes export passed. |

Run `npm test --prefix ezPosMobile` and `npm run check --prefix ezPosMobile` after workspace setup. Use a disposable `ezpos_test` database for backend integration runs. The emulator exercised phone and tablet sizes. A physical phone, tablet, camera barcode recognition, native APK installation and real shop-server network remain unqualified. This is a development bundle, with no signed APK or release deployment.
