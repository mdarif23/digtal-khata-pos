# Online store Phase 4 | Merchant workspace

13 December 2026 · Local implementation · Phase 5 has not started

## Outcome

The [store list](http://localhost:3001/account/online-store) and existing per-store URLs now support two workflows. An owner preparing a launch sees required checks, optional steps and fixes. A returning operator sees the active business, the selected store, current work and reporting allowed by their role.

The Phase 0 AUD-05 issue was an incomplete checklist and an overly broad interpretation of live status. Only published stores now show live actions. An unpublished store with a previous published version is labelled paused. A suspended store displays recovery guidance and no launch button. Phase 2 readiness drives the checks and availability counts. The Phase 1 store attribution and Phase 3 reservation, payment, pickup and fulfillment services remain authoritative.

## What to try

1. Choose the business in Account → Online store. Check plan usage, store status, public host, unpublished changes, attention and purchasable counts and last published time. The thumbnail uses the saved theme color and store initial. It identifies the store by color and initial.
2. For a new store, choose name, hosted subdomain and eligible theme. Select products. Configure delivery zones or pickup and payment methods. Use the readiness links to fix failed requirements. A custom domain is optional.
3. Open Preview. Run Test checkout to verify a quote without changing stock, taking money or dispatching a parcel. Publish explicitly when all required checks pass. Draft configuration and operational settings persist in the backend. Optional preview and test completion are local to the browser, business, store and store update timestamp. Preview records opening the link. It cannot verify that the external page loaded. A new draft may require repeating these steps.
4. For a live store, select today, seven days or thirty days. Compare values with the preceding period. Use Refresh to reload the store and its work. Open Pending confirmation directly from the store list or through Manage → Pending confirmation. Review order details and return to the same queue, page and filters.
5. To delegate, grant storefront.view plus the relevant permissions below in the existing role manager. A backend restart runs the existing idempotent permission seed for storefront.design. The new design permission is opt-in. Staff with storefront.view, products.view and products.edit can now control product visibility. Review these existing assignments before rollout.

## Definitions and decisions

| Display | Source and interpretation |
| --- | --- |
| Plan usage | Active non-archived stores against the hosted entitlement and maxStorefronts. Store creation is hidden without full management access or a free slot. Server creation checks still apply. |
| Unpublished changes | Current saved theme and design configuration compared with the last published snapshot. Catalog, checkout and other immediate settings have their own lifecycle. |
| Attention | Number of failed or warning readiness checks. One check may cover multiple products. |
| Sales and collections | Existing store analytics and profitability service. Net merchandise sales and payments received use their respective dates. All amounts use BDT. |
| Period comparison | Today, last 7 or last 30 business-local calendar days including the current partial day against the immediately preceding equal number of calendar days. The earlier period includes complete days. |
| Visitors and conversion | Tracked visitor sessions and the percentage with a matched order. A session does not establish a unique person. Tracking off and missing denominators are explicit. |
| Workload | Current all-date order counts for accessible branches. These remain independent of the sales period. A single order can appear in several queues. |
| Low stock | Purchasable variants with 1–5 eligible units. Five is a display threshold chosen for this phase. Sold-out items remain in readiness. |
| Customer and marketing links | Open the existing business-wide POS customer and campaign modules. Order links carry the storefront ID as well as the business ID. The POS blocks a mismatched business and prompts the operator to switch. |

### Queue rules

The account and POS use the same SQL conditions in [storefrontScope.ts](../apps/api/src/modules/commerce/storefrontScope.ts). All store links use the original hosted store attribution.

| Queue | Included orders |
| --- | --- |
| Open | Pending or completed with a nonterminal fulfillment state |
| Pending confirmation | Pending with a manual COD deadline |
| Dispatch | Accepted non-pickup orders still awaiting shipment |
| Pickup | Pending pickup orders, including ready for pickup |
| Failed payments | Pending orders with a failed gateway session. Late captures remain in Phase 3 exception handling. |
| Returns | Requested, partial and completed return states |
| COD outstanding | Completed delivery orders without a hosted gateway deadline and with money still due. The amount requires reports access. |

## Permission model

| Staff responsibility | Existing or new permission |
| --- | --- |
| Owner or manager | Wildcard or storefront.manage with full subscription access for creation, configuration, publication and restoration |
| Draft designer | New storefront.design permission for draft configuration and preview. It grants no publication, restoration or media-upload rights. |
| Catalog editor | products.view and products.edit for visibility changes. These permissions cover existing POS product access too. |
| Packing and fulfillment | orders.view plus the existing per-action controls such as orders.process, orders.pack and orders.ship |
| Cashier | orders.view and orders.mark_paid for eligible collections. Pending COD and gateway guards still apply. |
| Finance | reports.sales.view or finance.overview.view for store reporting. Order work requires orders.view separately. |
| Customers and marketing | customers.view and promotions.view respectively |

Use storefront.view for the account workspace. Financial reporting and publishing are enforced on the server. Operational staff can still see order-level amounts required by the existing POS workflow. Reporting covers the entire selected store. Do not grant reporting access for branch-only work. No role assignment was changed for a real employee.

## Architecture and compatibility

- [Workspace aggregation](../apps/api/src/modules/storefronts/workspace.ts) reuses the subscription, RBAC, sellability and branch access services. The existing list API keeps its array response for POS consumers. The account requests an expanded workspace response. Readiness work is batched across three stores at a time. Large multi-store catalogs still need load testing.
- [Store shell](../apps/website/src/components/account/store-shell.tsx) scopes the mounted workspace to business and store. It verifies response identity and rejects stale requests. The existing business switch reload remains in place.
- [Overview](../apps/website/src/components/account/store-dashboard.tsx) shares the shell detail and the existing [readiness panel](../apps/website/src/components/account/store-readiness.tsx). The analytics endpoint accepts an optional previous-period selection.
- [POS orders](../apps/web-pos/src/features/online-orders/pages/OnlineOrdersPage.tsx) carries store and queue in the URL. Search and detailed filters stay in browser history state, keeping the search text out of shared URLs. Changing stores or channels clears the previous queue.
- No schema migration, permission grant to a real user, payment transaction, real store publication or production deployment was performed.

## Tests

[Selected runner output and browser checks](ONLINE-STORE-PHASE-4-TESTS.txt)

| Area | Result |
| --- | --- |
| Backend | 81 passed, 0 failed, 0 skipped across seven PostgreSQL suites |
| Merchant website | 47 passed across eight test files |
| POS | 21 passed across six targeted order test files |
| Total | 149 automated tests passed. Nine additional Chromium checkpoints are listed separately. |

TypeScript checks passed in ezPosBackend, ezPosWebsite and the POS application project. Git diff whitespace checks passed. The storefront renderer was unchanged.

The backend run used an isolated ezpos_test database with mock payments and console email. It exercised real HTTP routes, custom staff accounts and database writes. It compared queue counts to POS lists, checked previous-day separation, tested a simulated failed session, verified draft detection after save and publish, checked cancellation and fulfillment regressions and tested denied staff actions. The packing user successfully started processing. The shared fulfillment suite separately covered shipment and courier workflows.

The [POS navigation tests](../apps/web-pos/src/features/online-orders/pages/StoreQueue.test.tsx) exercised mismatched business IDs, malformed links, queue clearing and returning from an order with the original search and page. The [Chromium smoke test](../apps/web-pos/store-workspace-smoke.mjs) ran against the local website with synthetic authentication and API responses at 1360 × 900 and 375 × 810. It checked plan limit, direct link, live layout, tracking off, retry, packing controls, optional progress after reload, publish refresh, Bangla, suspension and business switch. Run it from pos with `node store-workspace-smoke.mjs` while the website is listening on localhost port 3001.

## Before wider rollout

1. Run one end-to-end pilot with an actual merchant session, the POS signed into the same business and a test hosted subdomain. Confirm DNS, signed preview, publishing and POS session continuity. Browser fixtures and real backend tests ran separately.
2. Confirm the store-wide reporting entitlement with the merchant. Exercise packing, shipping and denial of payment and publication with a second branch and a real restricted staff account.
3. Confirm the five-unit low-stock threshold and test list latency with the largest merchant catalog. Review user-specific translations in the existing POS modules, which retain their own language conventions.
4. Retain the Phase 3 payment, offline-device and courier pilot gates. Phase 5 catalog scaling, design version restoration and serial assignment remain outside this change.
