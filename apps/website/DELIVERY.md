# ezPos commercial website • delivery review

12–13 December 2026 · local acceptance testing

The public site now presents retail workflows and actual subscription options. Visitors can try an illustrated checkout, compare limits, save a preference and review it in the right business. The work is suitable for local acceptance testing. Production billing remains unverified. No customer data was changed. Only temporary test clusters received migrations. No deployment was performed.

## Evidence and scope

[Initial audit and capability matrix](AUDIT.md) records the starting state, source paths, exclusions, eight accessible competitor references and two unavailable references. [File inventory](FILES.md) lists modified and new files. The sibling POS and storefront applications are unchanged. The browser runner reuses the installed Playwright package in the POS directory.

| Phases | Starting point | Delivery |
|---|---|---|
| 0 | Conflicting promises, role and API roadmap copy | Audit, competitor review and source-based feature matrix |
| 1–2 | Generic CTAs and flat navigation | Shared layout tokens, Inter and Noto Sans Bengali, auth-aware sticky header, keyboard disclosures, mobile menu, footer and language control |
| 3–4 | Static mock | Interactive sample cart, four sales modes, 18 clearly illustrative tour views and previous/next buttons |
| 5–6 | Short lists | Grouped directory, 16 product workflows including integrations, nine shop-specific journeys with related links |
| 7–8 | Bare price cards, empty interval and missing limits | Fresh public catalog per request, trial separation, annual total and conservative savings, active intervals, accessible comparison and configurable needs matching |
| 9–10 | Generic signup, first business assumed | Password controls and inline errors, same-browser plan preference, business switcher, confirmation, back navigation, saved location guard, account checklist based on usage |
| 11–13 | Roadmap statements and a single contact path | About, security, sales, support, recovery and hardware guidance without invented device certifications or testimonials |
| 14–16 | English pages, no sitemap | Server-selected locale and metadata, localized public journeys, canonical and alternate URLs, Open Graph, schema, robots, sitemap, help, migration and tutorials |
| 17 | No common analytics layer | Typed local browser events with event names only. No external provider or identifiers |
| 18–19 | Unmeasured responsiveness | Chromium, Firefox and WebKit viewport sweeps, accessibility scans, corrected account grid, reduced prefetch, localized font loading, more stable loading placeholder |
| 20–21 | Incomplete integration checks | Catalog and subscription safeguards, tests and repeatable browser harness |

### New routes

- /demo, /integrations, /security, /contact-sales, /hardware, /getting-started, /help, /tutorials, /blog, /migration
- /features/ with point-of-sale, inventory, products, purchases, suppliers, customers, due-management, expenses, finance, reports, online-orders, multi-location, staff, barcode and receipts
- /industries/ with grocery, clothing, electronics, cosmetics, wholesale, stationery, online-business, physical-and-online and multi-branch
- /robots.txt, /sitemap.xml, /opengraph-image and a custom missing-page view

### Architecture and operating decisions

SiteHeader, SiteFooter, Language, Directory, Detail, Start, Closing, Tour, Scene, PosPreview, Guide, Questions, Contact, Offers, Intent and PricingPlans share typed labels, scenarios and plan helpers. Request-specific language uses the lang query and a preference cookie. Public bodies render on the server with client islands for interaction. Marketing content is dynamic because the root HTML language follows the request. Private routes retain authentication and receive noindex headers. API calls use the existing token and membership architecture. Admin changes include Bangla controls, status labels, navigation and loading fixes.

The preference stores a public plan ID, interval, currency and quoted price locally. A changed quote requires review. The operating mode and draft business name use session storage. Explicit sign-out clears them. The chosen subscription is never silently applied to a business. Switching browsers, private storage restrictions or clearing browser data can lose the preference. Branch count is a plan requirement, separate from the three operating modes. A selected annual price is never divided into an advertised monthly figure. Savings require a unique comparable name, currency, features, support and limits. Missing limits cannot qualify a recommendation. Basic operations without explicit catalog flags are described separately. The portal and plan matcher route non-BDT billing to assistance because existing invoice logic uses BDT.

The backend catalog exposes only additional public trial length and a live-checkout indicator. Signup trial length comes from the active configured trial row and backend policy. In an outage the site offers registration and assistance without promising trial activation. A missing active trial record can leave a business without a subscription and requires an operator to resolve. Only the disposable test environment received a trial fixture.

The plan-change API accepts an optional quote for existing-client compatibility and compares it to server terms. Customer renewal issues a pending invoice and records a renewal request using existing subscription events. The provider verification transaction checks the invoice, currency, amount and live transaction reference and applies renewal dates after validation. Existing administrative renewal, trial switching and prorated upgrades of active plans retain their established policies. No new endpoint, schema change, price change, live payment configuration or production write. Review the customer renewal change with billing owners before release. To revert locally, restore the changed application files as a coordinated set. After use in a real environment, reconcile pending renewal invoices before any rollback.

## Follow-up improvements

The dashboard and settings page share a verification email control. It checks for provider acceptance, handles throttling and offers a retry after failure. Previously the dashboard reported success even if the request failed, and settings offered no control. Business settings wait for the matching business profile before allowing edits. Failed or incomplete profile loads show a retry without exposing editable defaults. The existing endpoints and membership checks remain in place. When invoice or payment history cannot be loaded, account and billing pages warn that records are incomplete and offer recovery. Empty records no longer imply that no charge occurred. On narrow screens, billing rows stack with field labels to keep status and invoice actions visible.

Recovery links, the dashboard, account navigation, plan changes, subscription cancellation choices, billing, support and payment outcomes now have Bangla copy. Server-supplied text is preserved. The homepage preloads local Inter and uses Next's experimental inline CSS setting. Generated directory cards and footer directory entries use native links. These links perform full page navigation, which reduces the number of components hydrated at startup. Recheck CSS delivery when upgrading Next.js.

## Phases 22–30

| Phase | Review |
|---|---|
| 22 | Bangla interface copy added to 14 account management and nine administrator components. Stored business input, option values, permission names and API identifiers retain their original values. Tested the store creation form and both administrator access states with local fixtures. |
| 23 | See the performance section for later mobile measurements. Disabled automatic account and administrator navigation prefetching to avoid unnecessary private requests. |
| 24 | Reviewed the PostgreSQL suites and updated the payment, portal, tenant isolation and background job fixtures. Customer renewal now expects a billable choice and a pending invoice. Duplicate renewal requests must conflict. Database execution is covered in phases 31–34. |
| 25 | Tested the real SSLCommerz adapter with HTTP replaced by fixtures, including amount, currency, reference and unavailable-validator cases. No request went to a merchant, gateway or sandbox. |
| 26 | Reviewed subscription and payment routes, membership middleware, trial state, grace periods and proration. The website refuses the admin view to a simulated regular member. This is separate from confirming authorization against a real business. No permission policy changed. |
| 27 | Payment verification now returns the optional subscriptionEffect field from the transaction that updates the subscription. Only confirmed changes emit activation or renewal events. Older responses without this field do not count as conversions. The transport remains local. |
| 28 | The demo includes [mobile media selection](public/demo/media-library-mobile.png) and [the shopper gallery](public/demo/media-storefront.png) from [the existing test catalog](../../docs/product-media-verification.md). No new account or customer data was used. |
| 29 | Added browser engine selection, Bangla store and audit log flows, role checks and payment event assertions. WebKit testing exposed a menu focus problem and inconsistent initial rendering after session restoration. The triggers now receive focus and streamed content hydrates with the same initial auth state as the server. |
| 30 | Local release review completed. Production readiness still depends on the checks below. No deployment, external notifications or database writes. |

## Phases 31–40

| Phase | Local result |
|---|---|
| 31 | Applied the existing 215 migrations to each of two temporary PostgreSQL 18 clusters. The first run exposed missing role setup in the signup test. It now uses the server's permission initialization. The fresh cluster passed all 12 auth cases without a trial plan, then the seeded run covered granting a trial once and denying a second trial. |
| 32 | Verified session initiation, amount validation, duplicate callbacks and IPNs, and foreign payment rejection locally. Merchant sandbox credentials were unavailable. No SSLCommerz network exchange was tested. |
| 33 | Verified trial expiry, reminders, suspension, reactivation, cancellation, downgrade and renewal behavior with synthetic data. |
| 34 | Exercised tenant isolation, role permissions and admin-only plan changes. Existing active-member billing access remains in force. |
| 35 | Removed the second interactive cart from the initial homepage view. The three-run mobile performance median improved from 85 to 87. The 90 goal remains open. |
| 36 | Added Bangla status and interval labels and links to all 19 sections across the three English policies. Original policy wording is unchanged. |
| 37 | Payment notifications now follow transaction commit. Tests check the receipt number, renewal message, duplicate handling, escaped template content and provider response errors. Mail is best effort after commit. There is no durable retry queue, and external delivery remains unverified. |
| 38 | Verified two test-catalog screenshots, their full-size links and a direct path to pricing on the bilingual demo. |
| 39 | Aligned sitemap alternates and canonical links, excluded duplicate English documents and added page-specific English and Bangla sales descriptions. |
| 40 | Built and tested locally. Hold production release until provider, permissions, policy and performance checks are complete. Nothing was deployed. |

## Phases 41–50

| Phase | Changes and evidence |
|---|---|
| 41 | Moved the six original checkout drawings into one local SVG, scoped Tailwind scanning to the website source and compared separate and inline stylesheets. The separate stylesheet reduced the measured transfer from 273 KB to 241 KB but delayed the largest paint. The final version uses inline CSS and isolates session-dependent footer links. |
| 42 | Added Bangla reference translations of the three policies. All 19 sections retain the English original in expandable panels. Added localized metadata, sitemap entries and alternates. The developer reference remains English. |
| 43 | Reviewed the subscription and payment routes and business middleware. Billing still checks active membership. The UI rejects a mismatched business profile and waits for membership before reporting a payment outcome. The browser tests check that a foreign business ID causes no verification request. |
| 44 | Registration now checks the success flag and business creation checks for a valid ID. Setup resets when switching businesses. Trial confirmation requires full access and a trialing state. A failed plan lookup can be retried without repeating setup. |
| 45 | Verification checks the returned payment ID and both verification flags. If the gateway omits its validation ID, the page reads the matching record from up to 100 recent payments. It never initiates another charge. Checkout requires a matching pending amount and currency, a valid payment ID and an HTTPS SSLCommerz destination. |
| 46 | When subscription scheduling data fails to load, the page offers a retry before allowing changes. Scheduled cancellation shows reactivation and preserves the separate option to end access early. Overdue subscriptions show the server-provided grace deadline when available. Renewal conflicts remain visible for billing review. |
| 47 | Registration no longer makes assumptions about email configuration. The signed-in verification endpoint distinguishes provider acceptance, unavailable delivery, an already verified address, throttling and delivery failure. A provider acknowledgment does not prove inbox delivery. |
| 48 | Increased touch targets, improved step and history contrast and made event rows wrap. The account navigation scrolls horizontally to reveal the current page on small screens. The policy tests check narrow screens, section links and original text access. |
| 49 | The first browser run exposed an incomplete payment fixture that crashed the account overview. The client now rejects incomplete records and shows a recovery action. Tests also cover mismatched checkout totals, missing validation IDs, stale selections and email failure states. |
| 50 | Local review only. No database writes in phases 41–50, no real payment requests, no external emails and no deployment. Review release conditions below. |

### Acceptance checks after phase 50

The homepage now renders the public navigation and plan selection based on whether the user is signed in. A guest session resolving in the background no longer forces the pricing grid to rerender. Plan prices and comparable annual savings are formatted once on the server. The client still passes the original numeric quote when selecting a plan. The setup guide uses ordinary links, and the browser can defer layout of the offscreen selling-channel section. Static decorative icons in the sample checkout and directory use local SVG sprites with the Lucide license embedded.

The expanded onboarding suite exercises the email verification endpoint over HTTP against the disposable database. It checks an unavailable provider, a rejected delivery, throttling, a successful retry, one-time verification, replay rejection and the already-verified response. The test intercepts provider HTTP calls and follows the link locally. No email left the test environment.

### Repeating the database checks

The latest acceptance rerun used PostgreSQL 18 on loopback with a unique password and synthetic data. Windows blocked the initial sandboxed startup. A first test command expanded one path into individual characters and selected unintended tests. That process was stopped, its scratch database was set aside, and all 215 existing migrations were reapplied to a new empty database in the isolated cluster. Only the corrected runs below count. All temporary PostgreSQL servers were stopped and their test directories removed. No existing database was used. For a repeat run, use a new isolated loopback cluster with only synthetic data, the existing migrations and a free-trial plan fixture. The 12-case run used only src/test/integration.auth.test.ts before seeding. For the combined run, use the fixture in ../web-pos/e2e/global-setup.ts. Run from apps/api in a clean shell with no live provider credentials. The test suites write records. Check the cluster identity independently before setting EZPOS_TEST_DATABASE_URL.

~~~powershell
if (-not $env:EZPOS_TEST_DATABASE_URL -or ([uri]$env:EZPOS_TEST_DATABASE_URL).Host -ne '127.0.0.1' -or ([uri]$env:EZPOS_TEST_DATABASE_URL).AbsolutePath -ne '/ezpos_test') { throw 'Missing isolated test database' }
$env:DATABASE_URL = $env:EZPOS_TEST_DATABASE_URL
$env:NODE_ENV = 'test'
$env:DOTENV_CONFIG_PATH = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
$env:E2E_DATABASE_URL = $env:DATABASE_URL
$env:AUTH_JWT_SECRET = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
$env:EMAIL_PROVIDER = 'none'
$env:TRIAL_PLAN_SLUG = 'free-trial'
$env:TRIAL_DAYS = '14'
$env:PAYMENT_PROVIDER = 'mock'
$env:INTEGRATION_TESTS = '1'
node --import tsx --test --test-concurrency=1 --test-force-exit src/test/integration.auth.test.ts src/test/onboarding.integration.test.ts src/test/subscriptionCore.integration.test.ts src/test/portal.integration.test.ts src/test/payments.integration.test.ts src/test/jobs.integration.test.ts src/test/isolation.integration.test.ts src/test/notifications.integration.test.ts src/test/rbac.integration.test.ts src/test/tenancy.integration.test.ts
~~~

## What remains

- **Needs environment verification.** Check production-like cookie domains, operator-configured trial eligibility, staff access policy, gateway reconciliation, email delivery, support ticket receipt and opening POS across origins. Verify concurrent requests, cancellation during checkout, scheduled changes, stale plans and recovery after payment failure before release. Existing account-level billing routes check active membership. Confirm whether staff billing access should be restricted further. Do not infer owner-only protection from the UI.
- **Requires business input.** Verify active catalog, trial policy, hardware models, support channels and payment credentials. Review terms, grace period, retry behavior, refunds, data retention and cancellation language against operations. The English commitments were preserved. Review the one-business wording, trial promises, renewal rules and cancellation options against current product behavior before release. No authorized merchant logos, customer stories, video or real POS screenshot account were available. The demo pairs illustrations with two actual test-catalog screenshots already tracked in this repository. No merchant is presented as a customer.
- **Partial localization.** English and Bangla cover marketing, directory and detail pages, plans, core signup fields and validation, contact forms, the main setup steps, recovery forms, account overview, settings, subscription management, billing history, payment outcomes and support controls. The store management and administrator interfaces now have Bangla navigation, static controls and selected status text. Bangla policy translations are for reference and require review. Developer examples, backend messages, some dynamically generated labels, stored plan names and some status text remain English. Native speaker and assistive technology review are outstanding. Locale preference is browser-specific.
- **Deferred.** No real external analytics, paid services, native apps, drivers or deployment. The local event layer cannot establish a first sale, first product or trial expiry. A newly verified renewal is recognized on an open payment page. Background-only payment confirmations do not generate browser events.

## Configuration and launch checks

Use the existing .env.example as a reference. Set NEXT_PUBLIC_SITE_URL to the canonical origin without a trailing slash, NEXT_PUBLIC_API_BASE_URL for the browser, API_BASE_URL for the server, NEXT_PUBLIC_POS_URL for POS navigation and NEXT_PUBLIC_STOREFRONT_BASE_DOMAIN where applicable. Match CORS, session and callback origins. EZPOS_WHATSAPP is optional and accepts international digits only. Keep gateway secrets on the backend. Confirm TRIAL_PLAN_SLUG and TRIAL_DAYS against the approved catalog. PAYMENT_PROVIDER, SSLCOMMERZ_STORE_ID, SSLCOMMERZ_STORE_PASSWORD and SSLCOMMERZ_SANDBOX remain operator-managed. Confirm the configured gateway redirect domain during sandbox testing. Other payment providers need their own reviewed destination rules. Set APP_URL to the public website origin for email links. The backend uses EMAIL_PROVIDER, EMAIL_FROM and RESEND_API_KEY. Keep keys out of browser configuration. Only configure live billing under separate authorization.

Before release, confirm billing access and test the provider sandbox, review translations and policies, verify DNS and metadata origins, run browser checks on physical equipment and validate actual email and payment delivery. No launch action is part of this work.

## Commands

Run from the repository root in a fresh PowerShell session after the root dependency install. These loopback settings are for the browser fixtures only. Use a separate shell for development.

```powershell
Set-Location apps/website
npm ci
$env:NEXT_PUBLIC_SITE_URL = "http://127.0.0.1:3197"
$env:NEXT_PUBLIC_API_BASE_URL = "http://127.0.0.1:3198"
$env:API_BASE_URL = $env:NEXT_PUBLIC_API_BASE_URL
$env:NEXT_PUBLIC_POS_URL = "http://127.0.0.1:57013"
$env:NEXT_PUBLIC_STOREFRONT_BASE_DOMAIN = "storefront.test"
npm run build
npm run lint
npx tsc --noEmit
npm test
npx vitest run src/lib/api
node qa/browser.mjs chromium
node qa/browser.mjs firefox
node qa/browser.mjs webkit
foreach ($engine in "chromium","firefox","webkit") { node qa/browser.mjs $engine --journey }
foreach ($engine in "chromium","firefox","webkit") { node qa/browser.mjs $engine --gallery }
Set-Location ../api
node --max-old-space-size=6144 node_modules/typescript/bin/tsc --noEmit
npx tsx --test src/services/email/email.templates.test.ts src/services/email/email.delivery.test.ts src/modules/purchaseComms/email.send.test.ts src/utils/subscription.test.ts src/modules/subscriptions/checkout-policy.test.ts src/modules/subscriptions/gateway-contract.test.ts
```

The browser test uses the production build and loopback ports 3197 and 3198, intercepting browser API requests and serving sample plans locally. It requires the web POS Playwright installation and matching browser binaries. To install missing binaries from apps/website, use `node ../web-pos/node_modules/playwright/cli.js install chromium firefox webkit`. It creates no real signups or transactions. The website integration command uses fixtures. The independent PostgreSQL results are listed below.


## Final local verification

| Check | Result |
|---|---|
| Next.js production build | Passed, 65 of 65 static generation steps |
| ESLint and TypeScript | Website lint and both project type checks passed. Backend used a 6 GB heap after the default heap ran out |
| Vitest | 39 passed in six files, including fixture API integrations and localized price formatting |
| Targeted backend tests | 38 passed covering email delivery and templates, subscription state, dates, proration, quote checks and the HTTP adapter with mocked SSLCommerz responses |
| PostgreSQL | 86 passed in ten suites with no skips. A separate signup run without a trial fixture passed 12 cases. The seven onboarding and recovery cases were also run separately before the combined suite. |
| Chromium, Firefox and WebKit | Passed at 320, 360, 375, 390, 414, 768, 1024, 1280, 1366, 1440 and 1920 CSS pixels. No detected horizontal overflow or uncaught page exceptions in the suite |
| axe-core | Zero automated violations on home, demo, pricing, FAQ, contact sales, signup and all three Bangla policies under the selected WCAG A and AA rules. This does not establish full conformance |

The viewport sweep covers public pages and detail templates. For this acceptance pass, Chromium repeated the full viewport sweep. Chromium, Firefox and WebKit completed the updated customer journeys including the checkout total, icon loading, signed-in plan links and footer. Firefox and WebKit full viewport sweeps were performed earlier. Separate gallery checks from phase 50 exercise the demo in both languages and verify the Bangla canonical URLs, paragraphs and navigation for each policy. These checks used browser engines on Windows. Physical devices still need verification. Separate scenarios exercise keyboard navigation, language persistence, cart controls, contact validation, catalog outage and recovery, sign-in, plan choice through verification and onboarding, business selection, stale quotes, expired access and payment outcomes. Additional scenarios cover Bangla password recovery and missing tokens, failed settings loads and retry, email verification requests returning 500, 429 and 200, Bangla subscription views and payment retries. The billing tests include a partial payment record and a mismatched checkout amount. The outage case checks that an unavailable history cannot appear as zero transactions, then reloads a populated invoice and payment list. The local event checks require one activation for a confirmed activation, a distinct event for a confirmed renewal, and neither for pending, unchanged or previously verified payments. Private flows use simulated responses.

### Homepage performance

Three consecutive Lighthouse 13.8.0 mobile lab runs on the isolated local production build used a sample catalog and anonymous session. The [measurement summary](qa/evidence/mobile-performance.json) retains all three runs for each comparison, including slower variants. All scored 100 for accessibility, 96 for best practices and 100 for SEO. The anonymous fixture returned HTTP 401 during session lookup, which Lighthouse logged as a console error.

| Run | Performance | Largest contentful paint | Layout shift | Total blocking time |
|---|---:|---:|---:|---:|
| 1 | 89 | 1.0 s | 0 | 440 ms |
| 2 | 95 | 1.2 s | 0 | 240 ms |
| 3 | 90 | 1.0 s | 0 | 430 ms |
| Median | 90 | 1.0 s | 0 | 430 ms |

The selected build reached the target median of 90, up from 89 at phase 50. One of three runs fell below 90. All runs met the 2.5-second LCP goal. Uncompressed document size fell from 268,234 to 256,193 bytes. The first change to session and offscreen rendering measured 89, the sprite variant measured 90 and the comparison without partial prefetching measured 88. Partial prefetching remains enabled. The fixture runs use separate ports because existing development servers occupied the default ones. Results from the conflicting ports were discarded. Profile homepage hydration and main-thread work on representative Android hardware before launch. Field INP is unknown. Lab blocking time cannot establish it.

For a repeat measurement from apps/website, open a separate PowerShell session with loopback ports 3297 and 3298 available. Build with the isolated QA settings below. The command uses .next/e2e and keeps the normal build separate. Close that shell afterward so the fixture URL stays out of normal development. Each run replaces coverage/lab.json.

~~~powershell
npm install --prefix "$env:TEMP/ezpos-qa-01a26af2" --no-audit --no-fund lighthouse@13.8.0
$env:EZPOS_PLAYWRIGHT_WEBSITE = "1"
$env:NEXT_PUBLIC_API_BASE_URL = "http://127.0.0.1:3298"
npm run build
node qa/lighthouse.mjs "$env:TEMP/ezpos-qa-01a26af2/node_modules/lighthouse/cli/index.js"
~~~

### Screenshot evidence

These local captures use illustrative data and sample prices. They do not establish live offers or actual customer activity.

- [Desktop homepage](qa/evidence/home-1440.png) · [Mobile homepage](qa/evidence/home-390.png) · [Bangla mobile homepage](qa/evidence/bangla-390.png)
- [Tablet demo](qa/evidence/demo-768.png) · [Desktop pricing](qa/evidence/pricing-1440.png) · [Mobile sales form](qa/evidence/contact-sales-390.png)
- [Mobile onboarding](qa/evidence/onboarding-390.png) · [Mobile subscription](qa/evidence/subscription-390.png) · [Bangla subscription](qa/evidence/bangla-subscription-390.png) · [Mobile billing](qa/evidence/account-billing-390.png)
- [Bangla store setup](qa/evidence/bangla-store-390.png) · [Bangla administrator view](qa/evidence/bangla-audit-390.png) · [Demo gallery](qa/evidence/gallery-en-1440.png) · [Mobile gallery in Bangla](qa/evidence/gallery-bn-390.png)
- [Scheduled cancellation](qa/evidence/scheduled-cancellation-390.png) · [Bangla terms](qa/evidence/bn-terms-320.png) · [Bangla privacy policy](qa/evidence/bn-privacy-320.png) · [Bangla refund policy](qa/evidence/bn-refund-policy-320.png)
