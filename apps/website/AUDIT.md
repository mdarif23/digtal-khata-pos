# Phase 0 • 12 December 2026

Clean worktree. Next 16.5 App Router, Tailwind 4, Inter, React Hook Form and Zod. Reviewed route inventory including account, admin, storefront controls, recovery and payment callbacks. Public pages share a sticky header, footer and auth refresh provider. Admin manages plan flags already. No public screenshot assets, locale layer, sitemap, conversion provider or detail routes. Vitest configured but absent from website dependencies. Existing keyboard focus and skip link are useful. Flat mobile links and static diagrams leave little room for comparing workflows.

## Reproduction by tracing existing source
- Footer and CTA say development/open soon while sign-up auto signs in, dashboard creates businesses. FAQ says roles and API are planned despite roles and a scoped storefront API. Homepage promises all modules. Billing says payments are coming while it calls initiate. No live backend or authorized demo session running.
- Pricing schema strips features, support, description and popularity. PricingPlans always offers both intervals, defaults monthly and every card links to bare sign-up. No plan state reaches the dashboard. describeLimit treats missing as unlimited.
- Portal subscription and billing use businesses[0]. Switcher hook exists but shell lacks a selector. Setup can repeat location creation on back. Success must rely on verification. No private data in a tour.
- Business activation requires an active TRIAL_PLAN_SLUG. TRIAL_DAYS defaults to 14 independently of plan.trialDays. Add only public trial duration on matching row and checkout availability to existing catalog. No schema, seeds, migrations or payment configuration changes.

## Reference review
Public HTML/navigation and conversion paths, without completing registrations. Exact visual typography, mobile rendering and gated flows not tested.
- [Square](https://squareup.com/us/en/point-of-sale) puts business types first with deep vertical links. Give individual shops indexable pages.
- [Shopify](https://www.shopify.com/pos) organizes product imagery and tour by store count and mobility. Pair a single prominent visual with shop selection.
- [Toast](https://pos.toasttab.com/) repeats demo and sales paths within industry navigation. Keep assistance visible.
- [Clover](https://www.clover.com/) separates pricing, systems, help and sales. Separate equipment from software.
- [Loyverse](https://loyverse.com/) leads with accessible entry, product modules and Q&A. Explain eligibility before signup.
- [Epos Now](https://www.eposnow.com/us/) anchors its hero on hardware and packages with awards. Use practical setup guidance without borrowing proof.
- [SumUp](https://www.sumup.com/en-gb/sumup-pos/) progresses from entry level to paid comparison and setup. Show real limits side by side.
- [Poster](https://joinposter.com/en) pairs trial with demo and groups sales and management. Offer a guided tour before registration.
- [Lightspeed](https://www.lightspeedhq.com/pos/retail/) and [TouchBistro](https://www.touchbistro.com/) inaccessible via web reader.

## Capability matrix
Source verification only. Paths relative to apps/web-pos/src/features and apps/api/src/modules respectively. All require appropriate permissions and subscription access.

|Capability|Frontend|Backend|Plan condition|Availability and treatment|
|---|---|---|---|---|
|Sale, payment records, receipts|pos, receipt-settings|sales, posSettings|core|Verified, show checkout without promising processing|
|Variants, serials, batches, expiry, import|products/import, products|products, inventory, productImport|product limit|Verified, illustrate|
|Orders, receipts of goods, supplier payments|purchases, Contacts|purchases, purchaseReturn, contact|purchaseManagement reserved|Verified, avoid tier claims|
|Customer balances|due-management|dueManagement|role|Verified, illustrate collection|
|Costs and reporting|Expense, finance, reports|expenses, finance, reports|advancedReports for profit|Selected reports, label|
|Outlets, transfers|locations, stockTransfers|locations, stockTransfers|multiLocation, maxLocations|Selected, label|
|Team|roles, users|roles, users|users limit|Verified, explain permissions|
|Commerce|online-orders, website integrations-center|commerce, integrations, storefronts|hostedStorefront, storefrontApi, woocommerceIntegration|Selected, avoid sync guarantees|
|Barcode and printing|barcodes, src/hardware|barcodes, hardware|device setup|Partial, specific models unverified|
|General API, native mobile, guaranteed backups, universal equipment|no proof|no proof|unknown|Unverified, exclude|
|Other candidate advanced features|inventory-health, loyalty, commission etc.|matching modules|not verified end to end|Withhold broad promises|

Sequence follows brief. Change website src/app, components, lib, config and tests plus public catalog as above. Use indigo, ink, mint and compact illustrated retail data. Follow with plan matching, explicit business selection, support, bilingual pages, SEO and browser QA.
