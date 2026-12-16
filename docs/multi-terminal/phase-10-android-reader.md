# Phase 10.1 · Android owner and inventory pilot

15 December 2026 · Mobile and QA · 0.10.0 · Internal verification

For the connected cash register, see [Phase 10.2](phase-10-2-android-checkout.md). This report describes the original reader pilot.

The [Expo app](../../ezPosMobile/app/App.tsx) implements the first step of Phase 10. The [Windows hardware hold](phase-09-windows-pilot.md) remains in effect. No shop deployment, mobile register, customer payment, stock adjustment, order mutation or database migration is included.

## Setup

Use Node 24 or later. From the repository root, install the workspace and build the shared library first. The Expo dependencies have their own lockfile so they stay out of the existing POS and backend images.

```powershell
npm ci
npm run build:shared
npm ci --prefix ezPosMobile
npm run check --prefix ezPosMobile
npm test --prefix ezPosMobile
```

On a disposable pilot API, set `EZPOS_NATIVE_ENROLLMENT=true` and `EZPOS_ANDROID_READS=true` and restart the API. Both settings default to off. Use an active test business with active branches and test staff assignments. On a paired shop API the configured store and local staff grant also apply.

Set `EXPO_PUBLIC_EZPOS_ORIGIN` to the trusted HTTPS origin of that API, without a path or credentials. This public build setting must never contain a secret. The Android emulator can use `http://10.0.2.2:PORT` to reach a loopback test service in Expo Go or a development build. Standalone release builds require HTTPS. Only use disposable test data with Expo Go.

```powershell
Set-Location ezPosMobile
$env:EXPO_PUBLIC_EZPOS_ORIGIN = "https://your-pilot.example"
npm start
```

Use a matching SDK 55 Expo Go client. For native development with a configured JDK and Android toolchain, use `npm run android`. The `npm run bundle` command exports Android JavaScript and assets. APK signing and physical device distribution are separate qualification steps.

## Using the reader

1. Enter the operator's email and password. Select a business and branch from the authorized list. Sign out and sign in again to change branches. No station code, cash session or terminal is required.
2. The owner sees today's net sales and profit in business time, outstanding invoice dues and low and zero stock counts. The app reuses the [web dashboard calculations](../../ezPosBackend/src/modules/sales/dashboardMatrix.service.ts). Last sync is the time of the latest successful overview fetch from the assigned API. It does not measure a shop server's replication lag.
3. Staff with `orders.view` can see the latest 30 WooCommerce and storefront orders for the selected branch, including in online-only mode. The list omits customer contact data and supports no fulfillment actions.
4. Inventory requires both `products.view` and `inventory.view`. Search by name, SKU or barcode. The camera performs an exact barcode lookup. If permission is denied, type the code. Select **Count**, enter a non-negative quantity and save a draft. English and Bangla digits are accepted. A second count updates the same variant's draft.
5. The [SQLite draft store](../../ezPosMobile/src/platform/counts.ts) separates counts by API origin, server identity, installation, user, business and branch. Saved drafts survive sign-out and application restart. They are local only, with no stock movement or upload. They are not independently encrypted. Device removal or clearing application data discards them. Preserve outstanding work before replacing a phone.

## Access and fallback

The [installed-session client](../../ezPosMobile/src/platform/client.ts) uses Android SecureStore for installation material and refresh state. Access tokens stay in memory. The password is used to discover branches and then to sign in to the chosen branch. Foreground verification and refresh require a connection. Errors leave local drafts intact. An operator who cannot confirm remote sign-out should revoke the session through **Settings → Hardware → Review my installed apps** on the original server.

The [read API](../../ezPosBackend/src/modules/auth/androidReads.ts) obtains the branch from the verified session and checks current rights for each request. Financial totals require owner access. Browser sessions, Windows register credentials and Android readers have separate routes. Set `EZPOS_ANDROID_READS=false` and restart the API to pause mobile reads independently. Revoke outstanding sessions if required. The existing web POS remains available.

## Verification

- The Android 36 emulator ran an exported Expo Go JavaScript bundle against a loopback API with disposable PostgreSQL data. The test selected Central, observed BDT 40 net sales, BDT 10 outstanding and one low-stock variant, saved a count of 7 against 3 units, denied camera access, restarted the app and found the count by typing the barcode. Signing in at North showed zero stock for the same variant and no Central draft.
- Five [mobile tests](../../ezPosMobile/test/reader.test.mjs) passed, including SQLite reopen, failed writes, draft isolation and origin checks. Mobile and backend TypeScript checks and the Android Hermes export passed.
- Seven [installed-session integration tests](../../ezPosBackend/src/test/deviceSessions.integration.test.ts) passed. The Android scenario covers the opt-in switch, assigned branches, online-only orders, live permission loss, exact barcode lookup and denial of sale posting.
- The existing web POS passed 669 unit tests, 43 browser tests and one checkout concurrency case across two API processes.

The Android device test used Expo Go on a virtual phone. Physical camera recognition, standalone installation, tablet layout and a real shop network remain unverified. Phase 10.2 adds the independent online register. Offline payment recovery and cart handoff remain later steps. No mobile selling is enabled.
