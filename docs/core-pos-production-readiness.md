# ezPos core POS production readiness

Audit date **12 December 2026**. **Production approval is on hold.** The audit found workflow defects in checkout recovery, purchase validation, receiving, product images and browser accessibility. The approved follow-up added durable retry protection to purchase creation and receiving. The isolated ten-minute production-build run reconciled 4,752 checkout writes, with 584 ms checkout p95 and 407 ms catalog p95. The representative Edge and Windows Narrator pass covered all eight core route states. Physical hardware checks were skipped at the user's request because equipment was unavailable. Provider sandbox checks remain pending. Deployment and deployment-environment verification are excluded from this audit at the user's request.

Evidence links under `pos/test-results` refer to local test artifacts. The repository includes the measured results in this report and the test code to reproduce them.

Testing used the existing loopback PostgreSQL 18.6 database named `ezpos_test`, new test businesses, Microsoft Edge driven by Playwright, and Node.js 26.13.0 on Windows with eight logical processors. Migration `0207_purchase_write_requests` was applied to `ezpos_test` only after approval. No production connection, real customer account, payment gateway credential, or physical printer was used.

## Workflow results

| Page | UI to storage and refresh path | Verified evidence | Remaining checks and findings |
| --- | --- | --- | --- |
| Checkout `/` | `PosPage`, Zustand cart and React Hook Form → quote and sale endpoints → validated pricing, payment and stock transaction → batches, serials, movements, payments and receipt → cache refresh and cart reset | Edge verified recovery after a lost cash response, held-cart recovery, cash and due sales, and the last-unit race between cashiers. The local mixed load sustained 80 cash sales with no failed requests. | Full payment and shortcut variants, physical scans, printer and drawer behavior, real gateway callbacks and production cashier capacity remain open. |
| Sales `/sales` | React Query from `/api/sold_products`, client grouping and filtering → server-scoped receipt, refund, void, exchange and due endpoints → sale, allocation, inventory and ledger transactions | Edge rendered the original receipt preview and passed a partial restocked refund, an even exchange, cash upgrade and surplus-refund exchanges, a cash sale void, and partial collection in Due Management. Database tests reconciled refund, stock and profit. The history benchmark used 6,000 initial sales. | Remaining filters, export availability, physical reprinting, and provider-based exchange refunds remain unverified. The list fetches and filters the full dataset. |
| Add/edit product `/product/addproduct`, `/product/:id/edit` | React Hook Form and Zod → `/api/product` and `/api/product/:id` → transactional product/variant updates, opening batches, serials and movements → catalog invalidation. Image upload follows the product write. | Edge created a product, kept its edits at the navigation prompt and saved a rename. It generated four variant combinations, persisted a default and price, and verified that selling a 12-piece package locked its conversion factor while its price remained editable. API tests exercised auto SKU, opening stock and batch requirements. Component tests covered the image failure path. | Image upload to test storage and tracking changes on established products remain open. |
| Products `/product` | `/api/products` → catalog query joined with location stock → React Query cache → client filtering, variant rows and CSV export | Edge verified filtered and selected-row CSV exports, CSV import and history, product-level branch stock, and keyboard expansion of variant-level branch stock. Seven units of the stocked variant appeared only at the receiving branch, while the sibling stayed at zero. The catalog API was measured at 100, 1,000 and 10,000 products. | Scanner and label printing and browser coverage for additional import formats remain open. |
| Create purchase `/purchases` | Catalog and local purchase cart → `/api/purchases` with Zod and authoritative financial/UOM calculation → document sequence, purchase header and line snapshots → purchase-list refresh | API regression confirms 20% off ৳5 produces ৳4. Database cases cover UOM snapshots, tax, shipping, ledger reconciliation and receipt-cost revaluation. Concurrent retries returned one order. | Payment at order entry, draft state, communications and long-order keyboard navigation were not verified as browser workflows. API integrations must send a request key to obtain replay protection. |
| Receive purchase `/receive-items/:id` | Purchase and line fetches → React Hook Form, tracking and UOM checks → `/api/purchases/receive` → locked order and lines, accepted batches/serials/stock and rejected delivery records → refresh products, purchases, landed costs and due | Edge verified partial and final receipt, short-delivery cancellation, serial entry and dated batches. Database tests covered overlapping receipt writes, UOM, landed-cost deltas, returns and valuation. Concurrent retries produced one receipt and one payment. | This page loads tenant-wide purchase headers and location-context items before filtering to one order. API integrations must send a request key to obtain replay protection. |
| Purchase list `/purchases-list` | Debounced search and URL filters → `/api/purchases/list` → server summaries, statuses, filters and pagination → per-purchase details and linked actions | Edge previewed and downloaded a purchase order PDF, linked to receiving twice, and verified supplier payment and return outcomes. An Edge selection covered product-name and order-number search, switching queries and clearing the filter. Browser search and the paginated API were measured with 2,000 orders. | Physical print, external sharing and bulk export availability remain open. |

Server-side review traced authentication, business membership, subscription write access, location context and action-specific permission gates. Sale creation also resolves the terminal and physical sales mode. Receiving locks the order before it evaluates remaining line quantities. Sale creation and refunds have separate transaction and request identity flows. These code checks and the selected role and location tests do not establish complete permission coverage.

## Bug ledger

| ID | Severity | Trigger and expected result | Root cause and change | Regression and status |
| --- | --- | --- | --- | --- |
| POS-01 | P0 | Complete a sale and reload while its response is pending. Recovery should return the original sale and receipt. | The till retained a key but rebuilt a different payload after reload, which the API rejected with `409`. The register now saves the original online sale request before sending it and exposes a scoped retry. The register blocks submission when it cannot save recovery data. | Browser recovery passed both with and without a reload. The original request, invoice and ৳20 change were preserved. PostgreSQL confirmed one sale, one payment and one stock deduction per case. Simulated storage failure kept the cart and sent no sale request. |
| PO-01 | P1 | Apply 20% to a ৳5 purchase. Expected discount ৳1 and payable ৳4. The prior validator rejected the order. | Percentage and fixed monetary values were both compared to the currency subtotal. Percentage validation now checks the existing 100% limit and the service applies the existing formula. | New database regression passed. |
| PO-02 | P1 | Repeat one create submission while the original remains pending or retry after a missing response. One order should represent the intended action. | The write had no durable request identity. The POS now saves a key and exact payload before sending. The server saves the original response in the same transaction as the order. | Concurrent POSTs and browser reload after a dropped committed response passed on `ezpos_test`. |
| GRN-01 | P1 | Refuse the entire delivery, record a reason and save with zero payment. The rejected quantity should be recorded and accepted stock should remain zero. | The submit button only counted accepted stock and payment. It now permits rejected-only deliveries and names that action. An explicit remaining-quantity action fills eligible untracked lines without overwriting rejected lines. | Existing backend rejection tests passed. The new Edge workflow submitted the rejection and confirmed `receivedQuantity = 0` and `rejectedQuantity = 1`. |
| GRN-02 | P1 | Resume after a lost response for a partial receipt. The original delivery and payment should appear exactly once. | Row locks enforce outstanding quantities. The saved request identity now distinguishes a retry from a new delivery. | Concurrent retries produced one receipt and one payment. Browser reload after a dropped committed response returned the original receipt. A partial receipt still replayed after the order was complete. |
| CAT-01 | P1 | Create a product with a selected image. The attach step should receive the saved product ID. | The toast helper discarded the create response. It now returns the result. Product submissions also use a synchronous guard. | New regression verifies the created ID is returned and passed back to the form. Live storage remains unverified. |
| CAT-02 | P1 | Save a product when the storage PUT fails. The app should preserve the saved record and report the failed image. | The upload registered metadata without checking the HTTP result. The upload now rejects failures, and the form reports a partial success without repeating product creation. | New regression verifies a failed PUT never registers image metadata. |
| PO-03 | P2 | Navigate to the order discount field with assistive technology and switch the entry mode. The amount and active mode should be announced. | The old label wrapped two buttons and the input. The label now targets the field, and the mode buttons expose names and pressed states. The original Edge trace confirmed the unnamed input. | New Edge workflow located the amount and mode by their accessible names. |
| POS-02 | P2 | Open the register at 390 × 844. The toolbar and its controls should fit without document scrolling. | One action group could not wrap. The initial document width was 448 px, clipping the customer display and language controls. Toolbar groups can now wrap at narrow widths. | Passed all six viewport sizes on the final run. |
| POS-03 | P1 | Run eight cashiers against shared stock while catalog, sales, purchasing and receiving requests are active. The initial local checkout p95 was 5.00 seconds. | Expiry, drawer and loyalty reads used the shared pool from inside a sale transaction, so a sale could hold one connection while waiting for another. These reads now reuse the active transaction. Inventory and invoice locks remain in place. | The first comparison lowered checkout p95 to 2.38 seconds, with all 80 sales, payments and stock deductions reconciled. |
| PO-04 | P1 | Search a 2,000-order purchase list. One initial Edge sample took 13.45 seconds. | The service repeated search and item aggregation across data, counts and summary. One tenant-scoped query now shares the matches and aggregates and loads communication details for the displayed page. The browser cancels obsolete list requests. | Purchase-list integration covered search, totals, filters, pagination and isolation. The first comparison measured 3.17 seconds in Edge. |
| PO-05 | P1 | Load the unfiltered list during five minutes of mixed traffic. Its median reached 21.80 seconds and the reader missed its sample-count floor. | PostgreSQL reran the aggregate 2,000 times when joining it back to the headers. The list now aggregates directly from matching headers and keeps line-free orders. | The five-minute rerun passed. The unfiltered reader completed 100 requests with a 59 ms median and 437 ms maximum. |
| CAT-03 | P1 | Validate a CSV with an invalid price, then import a corrected file containing two products with the same new unit. | The frontend read totals at the wrong response level, leaving Import enabled on invalid rows. Concurrent product groups also reused unit IDs before the creating transaction committed. The frontend unwraps the actual totals. Import groups now commit in order within a session, reuse matching master data, and clear cached IDs after a failed group. | Edge blocked the invalid file, imported both corrected rows and found the completed session in history. Product-import unit and PostgreSQL integration selections passed. |
| A11Y-01 | P2 | Open product variants or choose an import file using only the keyboard. Open a sale refund dialog and dismiss it with Escape. | A click-only product row and hidden file control blocked keyboard use. The refund dialog did not restore focus to the action that opened it. Added a variant toggle with expanded state, a focusable file input and named mapping controls, and explicit refund focus restoration. | Edge keyboard branch-stock and mobile refund focus checks passed. |
| QA-01 | P2 | Receive 4 units at ৳100 and 6 at ৳200, then return ৳600. Current receipt-cost rules produce a ৳1,600 invoice and ৳1,000 due. | The lifecycle test still expected the original ৳1,000 order estimate and ৳400 due. The test now asserts the receipt-adjusted amounts, with no accounting code changes. | The lifecycle and reconciliation suites passed 11 of 11 cases on the final rerun. |

## Browser layout and accessibility

Eight rendered routes, including both product form modes, passed document-overflow checks at 1920 × 1080, 1366 × 768, 1280 × 720, 1024 × 768, 768 × 1024, and 390 × 844. The final sweep found zero uncaught page errors. It captured desktop and mobile screenshots of all eight routes. The mobile checkout screenshot pair shows the previously clipped display and language controls visible after the fix.

- [Mobile checkout before](../apps/web-pos/test-results/core-pos-layout/checkout-mobile-before.png)
- [Mobile checkout after](../apps/web-pos/test-results/core-pos-layout-verified/core-pos-layout-core-POS-routes-fit-all-six-viewport-widths/checkout-390x844.png)

The discount mode buttons have accessible names and pressed states, and the purchase discount field has its own label. The receiving action fills eligible quantities with one click. The browser checks exercised accessible selectors and page overflow. They did not audit screen-reader output, color contrast, full keyboard traversal, or all modal sizes and states.

The follow-up used axe-core 4.14.0 in Edge with eight desktop states and four mobile dialogs, alongside keyboard traversal and saved accessibility-tree snapshots. The first scan caught group navigation rendered outside list items, an unnamed product image input, contrast below 4.5:1 on helper and status text, and controls with inaccessible names or invalid image-placeholder semantics. All four dialogs kept focus inside when tabbed in both directions and closed with Escape. Sales refund initially failed to return focus to its opener. These checks cover roles, names and focus behavior in Edge. Spoken output from an actual screen reader still requires manual verification. [Initial accessibility findings](../apps/web-pos/test-results/core-pos-a11y-followup/core-pos-accessibility-aud-ce3ac-d-keyboard-focus-in-dialogs/core-pos-accessibility.json)

The final Axe scan reported zero definite violations in 15 rendered states. It covered all eight core route states in desktop light mode, checkout, Sales and the purchase list in desktop dark mode, and four mobile dialogs. Each dialog kept focus inside during 12 forward and 12 reverse Tab steps, closed with Escape, and returned focus to its opener. The scan still flagged 67 node instances for manual review across the states, including 29 hidden-focus, 25 contrast and 13 visible-label checks. These flags can repeat the same element on different routes. The keyboard results apply to the tested interactions. [Final Axe findings and keyboard snapshots](../apps/web-pos/test-results/core-pos-accessibility-confirmed/core-pos-accessibility-aud-ce3ac-d-keyboard-focus-in-dialogs/core-pos-accessibility.json)

The targeted follow-up checked purchase-list search, filter selection and sorting by keyboard, Tab and Space navigation through discount controls, and focus and error feedback after an invalid product submission. Eleven sampled text/background pairs met 4.5:1, including purchase filter counts and sort arrows in light and dark themes, receiving resolution instructions, and refund table and input text. The purchase tabs now expose pressed state and the current sort header exposes direction. Notification icon text is decorative for assistive technology, and the checkout avatar background was darkened. The earlier mobile dialog checks verified keyboard containment and focus return for the hidden-focus flags. They did not establish behavior for every modality or screen reader.

Windows Narrator ran in an InPrivate Edge window using synthetic `ezpos_test` fixtures. The actual announcements were verified in Narrator’s Speech Recap. This closes the representative Windows Narrator and Edge pass across all eight core route states. Other screen-reader and browser combinations were outside this pass. [Microsoft Narrator Speech Recap](https://support.microsoft.com/en-us/accessibility/windows/narrator/chapter-2-narrator-basics)

| Route state | Verified spoken output |
| --- | --- |
| Checkout | Product search name and role, notebook price and stock, add-to-cart feedback, Payment dialog title and total, Cash toggle state and editable Cash Receive input. |
| Sales | Search sales name, edit role and receipt/product hint. The return dialog announced the line quantity, its range, and associated row and column. |
| Add product | Product Name edit control and entry hint. |
| Edit product | Product Name edit control and the saved notebook name. |
| Products | Search products edit control with product, SKU and barcode hint. |
| Purchase creation | Order discount type group, Fixed amount on, Percentage off and then on after Space, and Order discount spin button with value 0 and range 0–100. |
| Receiving | Serial Numbers dialog title, Serial 1 edit field and scan-or-type hint. |
| Purchase list | Search purchase orders edit control and order, supplier, phone, product or SKU hint. |

## Verification summary

| Suite | Selected cases | Evidence |
| --- | ---: | --- |
| PostgreSQL integration | 107 distinct cases | All selected cases passed on a correctly configured run or rerun. The initial 98-case run was 97 passed and 1 failed. The lifecycle expectation, low-value discount, retail and costing cases passed in the final 11-case rerun. The last-unit and duplicate-sale tests passed. A serial check selected without its fixture failed with 401 and passed when the fixture ran. |
| POS, product and purchase Vitest suites | 229 distinct cases | Latest grouped run was 228 passed and 1 failed at the supplier email form's default DOM wait. The email file passed all 8 cases when rerun on its own. The initial payment-modal timeout also passed on rerun. |
| Edge Playwright workflows and layout | 7 distinct passing cases | Checkout/cart, product list/edit, cash/due, purchase/return, sale/refund, discounted purchase with a rejected delivery, and viewport checks. The initial runs exposed the unnamed discount field and mobile overflow. Retried after a local connection failure and a resource-constrained run. The final layout run disabled background jobs. |

Seven new automated tests passed across these selections. The automated selections had zero explicit skips. The audit separately skips physical-device checks and leaves provider checks pending without sandbox credentials. Other suites and workflow variants were outside these runs. Frontend typecheck, frontend production build, and backend build passed. The frontend build still reports large chunks.

The purchase retry follow-up passed 41 PostgreSQL integration cases, three focused frontend cases, and one Edge workflow. The Edge test forwarded each POST, confirmed a real 201 from the API, and discarded the response before the browser received it. After reloading the tab, retrying returned the identical order and partial receipt. The database tests confirmed that concurrent retries produced one purchase, or one receipt and one payment, and that a failed receipt could retry without leaving a request snapshot or partial write.

Scenario A reproduced the exact stock sequence **0 → 60 → 100 → 85 → 90** and checked that replaying the same refund left stock at 90. Its profit report reconciled the ৳750 refund, ৳500 restored cost, and ৳500 adjusted gross profit. Scenario H reproduced **৳8,500** landed inventory cost, **৳85** unit cost, **৳2,400** revenue, **৳1,700** COGS, **৳700** gross profit, and **৳6,800** remaining inventory valuation with 80 units. These scenarios ran against the API, database and report endpoints.

Scenario B reproduced **0 → 120 → 96 → 91** base pieces across purchase, receipt, and sales in boxes and in pieces. Refunding one box and two pieces as sellable stock restored **105** pieces. The sale rows preserved a cost of ৳100 per piece, with sales revenue of ৳3,000 for the boxes and ৳650 for the pieces. The profit report reconciled ৳1,760 refunded, ৳1,400 restored cost, and ৳390 adjusted gross profit. The batch, offline replay and location report integration selections passed all 18 cases, including FEFO expiry checks and original-batch restoration on return.

The checkout recovery follow-up passed five Edge checkout cases and two more Edge cases covering cashier restrictions and catalog isolation between businesses. A keyboard rerun verified F1 and F8 focus, F6 payment, and Escape dismissal. All 51 focused component and store cases and 101 selected database integration cases passed. The serial test followed accepted units through receipt, checkout, refund and resale. The earlier sale link remained available after restocking and moved to the new sale when the unit was sold again. Credit and location tests exercised customer and supplier payments, access to assigned locations, and report scoping. The payment intent suite used simulated providers for hosted card checkout, Bangla QR, callback verification and settlement handling. It did not transact with a real payment gateway.

### Browser follow-up on the core routes

| Flow | Evidence |
| --- | --- |
| Retail chain through all seven core pages | Created a product in the form, kept unsaved changes at the navigation prompt, saved a rename, and found it in Products. Created a 10-unit supplier order, opened its document preview, and received 6 then 4 units. Recorded ৳200 on receipt and another ৳100 through Supplier Payables. Sold three units for ৳360 at the register, opened the original receipt preview from Sales, and restocked one unit through a partial customer refund. A one-unit supplier return then left 7 units in stock and ৳420 due. The sales profit report reconciled the ৳120 refund, ৳80 restored cost, and ৳80 adjusted gross profit. |
| Short-delivery cancellation | Received two of three units and cancelled the outstanding unit with the supplier-shortage reason. The app cleared the outstanding quantity, decreased the payable from ৳150 to ৳100, and kept the two accepted units in stock. |
| Products CSV | Searched for one of two catalog records and downloaded the CSV. It contained the header and exactly the matching row, with the other product excluded. |
| Held sale and customer credit | Used F2 to hold and F3 to resume. Sold the held cart to a selected customer on ৳100 due, collected ৳40 through Due Management, and verified ৳60 remained on the receipt. |
| Last-unit contention | Released two signed-in Edge cashier submissions together against one available piece. The API accepted one submission. The other cashier kept the payment dialog open, and PostgreSQL showed one sale, one ৳100 cash payment, and zero units remaining. |
| Branch inventory | Switched from a location with four units to an unstocked branch. Products showed the item as out of stock and the register prevented charging for it. |
| Serial selection | Entered two serial numbers in the receiving dialog, selected the second serial at the register and completed a cash sale. Only the first serial remained available. |
| Batch expiry and FEFO | Entered three dated batches through receiving. The register picker showed the two eligible batches and hid the expired batch. Automatic checkout consumed the earlier eligible expiry and left the later batch available. |
| Even exchange and cash sale void | Exchanged one item for a same-price replacement through Sales. The exchange showed ৳0 difference, restored the original item, and deducted the replacement. Voided a separate cash sale through Sales and verified that the sold unit returned to stock. |

The combined Edge run reported all nine browser workflows above as passed against `ezpos_test`. Playwright stalled during Windows web-server teardown and was stopped after the ninth result. The separate opt-in load case also passed. Earlier attempts timed out on inaccurate test locators and on the terminal setup prompt reopening after dismissal. The lifecycle tests use the real terminal-binding flow on the isolated test business. The optional dismissal path remains unverified in longer workflows.

### Performance follow-up regressions

The 20 purchase-list and checkout-feature integration cases and 22 drawer and loyalty integration cases passed. The backend build and frontend typecheck passed. Edge verified purchase search by line product and document number, clearing the search, variant generation and editing, the lifecycle of a 12-piece packaging unit, and collecting a ৳55 cash difference for an exchange. The exchange form disabled submission for a ৳54 entry. Selected-row CSV export included only the selected product, and the serial refund restored the exact serial sold. The retail chain, two lost-response checkout cases and last-unit race passed again after the checkout changes. During the browser runs, early locator and setup failures were corrected and rerun. The Windows Playwright server teardown was stopped after results were reported.

Edge verified the purchase PDF preview, order-number filename and PDF signature on the built backend with Chromium Headless Shell. The same download timed out on the Windows watch-mode backend. To repeat the passing setup, build the backend, set `E2E_API_BUILT=1`, and point `PUPPETEER_EXECUTABLE_PATH` to the installed Chromium Headless Shell executable.

### Sustained-load follow-up verification

Edge verified all four targeted workflow gaps across the final selections. It expanded product variants with Enter and confirmed branch-specific stock, sold a package of 12 and verified that its quantity factor locked, recorded a ৳35 cash exchange surplus and verified its completed cash allocation in PostgreSQL, and exercised CSV import from keyboard navigation through validation, completion and history. The purchase-list integration suite passed 14 cases, including a regression for a header with no lines. The product-import selections passed 21 unit and integration cases. The frontend typecheck passed, and the backend build passed with a 3 GiB Node heap after the default heap limit was exhausted. Bulk-import throughput was outside the sustained workload. Windows Playwright teardown was stopped after the selected assertions reported their outcomes.

## Performance measurements

Authenticated `GET /api/products` requests ran against the real local API and PostgreSQL. Each size used one active variant and one in-stock location per product in a synthetic test business. Timings include response transfer and JSON parsing. The result is the median of five requests after one warm-up, with other audit work running on the machine. The endpoint returns the full catalog at all tested sizes.

| Products | Uncompressed JSON | Median | Samples |
| ---: | ---: | ---: | --- |
| 100 | 84,993 bytes | 50 ms | 47, 48, 50, 51, 57 ms |
| 1,000 | 850,894 bytes | 228 ms | 213, 216, 228, 251, 255 ms |
| 10,000 | 8,518,895 bytes | 2,388 ms | 1,944, 2,044, 2,388, 2,486, 2,876 ms |

The catalog benchmark above is a single-endpoint baseline from the earlier audit.

### Production-size local workload

A fresh `ezpos_test` business held 10,001 products and 12,501 variants, including 500 products with six variants, plus 6,000 sales with 18,000 lines and 2,000 purchases with 12,000 lines. Historical data was seeded directly for read volume. Timed writes used the real authenticated endpoints. Eight independent cashier accounts each completed ten cash checkouts against the same stock while four parallel readers exercised the catalog, sales history, purchase list, and receiving-items endpoints. A separate phase created and fully received five 80-line orders. Services ran on loopback with background jobs disabled. Times include API transfer and JSON decoding. The Edge search samples measure time from interacting with the search field until the result appears, so they can include any data loading still in progress.

| Workload | Requests | Median | p95 | Largest response |
| --- | ---: | ---: | ---: | ---: |
| Warm catalog | 12 | 1,188 ms | 1,849 ms | 9.21 MB |
| Warm sales history | 12 | 772 ms | 858 ms | 11.14 MB |
| Warm purchase list, 50 rows | 12 | 132 ms | 159 ms | 35 kB |
| Warm receiving items | 12 | 294 ms | 313 ms | 7.57 MB |
| Checkout during mixed traffic | 80 | 431 ms | 5,002 ms | 2.9 kB |
| Catalog during mixed traffic | 6 | 2,085 ms | 2,998 ms | 9.21 MB |
| Sales history during mixed traffic | 6 | 1,188 ms | 1,659 ms | 11.15 MB |
| Purchase list during mixed traffic | 6 | 1,012 ms | 1,111 ms | 35 kB |
| Receiving items during mixed traffic | 6 | 980 ms | 1,229 ms | 7.57 MB |
| Create 80-line order | 5 | 42 ms | 63 ms | 117 bytes |
| Receive 80-line order | 5 | 529 ms | 647 ms | 240 bytes |

The final 104-request mixed run finished in **12.16 seconds** at **6.6 sales per second**, with zero non-2xx responses. The longest checkout took 5.94 seconds. PostgreSQL confirmed 80 distinct sales, 80 payments totaling ৳8,000, stock decreasing from 500 to 420, and 400 receiving records covering 800 accepted units. [Final load measurements](../apps/web-pos/test-results/core-pos-load-cashiers/core-pos-load-measures-lar-118b4-rs-alongside-eight-cashiers/core-pos-load.json)

Single Edge samples on the final run were 3.21 seconds for register search, 441 ms for adding the item to the cart, 2.76 seconds for product search, 3.63 seconds for sales search, and 13.45 seconds for purchase-order search. The first run measured 2.55 seconds for purchase-order search, showing substantial variability. The first two API runs put checkout p95 at 4.49 and 6.75 seconds. Host activity varied across runs. These are local capacity samples with synthetic history and short bursts. Network latency, production concurrency, long-running saturation, and production resource consumption remain unverified. With only 5–12 samples in several rows, the reported p95 is the observed maximum for those rows.

The unpaginated catalog and sales history returned the largest responses. Receiving also fetches all purchase items before narrowing to one order. The measured checkout tail under mixed traffic keeps performance open even though all writes succeeded. No latency budget or production infrastructure was part of this run. The load test is opt-in through `E2E_CORE_POS_LOAD=1` and creates a fresh test business per run. It uses the Playwright loopback database guard and an explicit `current_database()` check before fixtures are written.

### Checkout and purchase search after optimization

The same Playwright load case ran twice after the fixes against fresh businesses on loopback `ezpos_test`. The fixture counts, eight cashier sessions, four readers, large-order phase and assertions were the same as the baseline. The second run also included the transaction change for customer loyalty reads. Both runs completed all 104 mixed requests without an HTTP error and reconciled 80 distinct sales, 80 payments totaling ৳8,000, stock decreasing from 500 to 420, and 800 units accepted across the five large orders.

| Metric | Baseline | First comparison | Final comparison |
| --- | ---: | ---: | ---: |
| Mixed checkout median | 431 ms | 591 ms | 391 ms |
| Mixed checkout p95 | 5,002 ms | 2,376 ms | 2,760 ms |
| Mixed checkout slowest | 5,941 ms | 2,941 ms | 4,038 ms |
| Cash sales per second | 6.6 | 9.8 | 9.6 |
| Warm purchase-list API median / p95 | 132 / 159 ms | 51 / 14,558 ms | 53 / 56 ms |
| Mixed purchase-list API median / p95 | 1,012 / 1,111 ms | 296 / 634 ms | 313 / 798 ms |
| Edge purchase-order search | 13.45 s | 3.17 s | 4.02 s |
| Edge checkout item search | 3.21 s | 1.56 s | 2.28 s |

The final 104-request mixed phase took 8.37 seconds. Checkout p95 fell 45% relative to the baseline, and purchase-list API median under mixed traffic fell 69%. Browser purchase search uses a single sample per run, including any initial loading and debounce. An earlier baseline had a 2.55-second sample. The first optimized run had a 14.56-second warm purchase-list API outlier, and the final run had a 9.06-second warm catalog outlier. The cause of those outliers is unconfirmed. Sustained production-like load, realistic network latency and resource telemetry remain open. [First optimized measurements](../apps/web-pos/test-results/core-pos-load-optimized/core-pos-load-measures-lar-118b4-rs-alongside-eight-cashiers/core-pos-load.json) [Final optimized measurements](../apps/web-pos/test-results/core-pos-load-performance-final/core-pos-load-measures-lar-118b4-rs-alongside-eight-cashiers/core-pos-load.json)

### Five-minute sustained workload and slow-request diagnosis

Each run used a fresh loopback `ezpos_test` business with 10,001 products, 6,000 existing sales, 2,000 purchase orders and 5,000 units of one shared checkout SKU. Eight cashier streams attempted one sale per second each. Five reader streams targeted one request every three seconds each and waited for a response before sending another request. The readers covered full catalog, sales history, the unfiltered purchase list, a specific purchase search, and the receiving items feed. The built backend ran with background jobs disabled. The test measured time to response headers, transfer, JSON decode, host CPU and memory, and aggregate PostgreSQL activity every two seconds.

The first run completed 2,788 requests with zero HTTP failures and reconciled 2,380 cash sales, ৳238,000 across 2,380 payment rows and 2,620 remaining units. The harness failed its minimum-sample check for the unfiltered purchase list, which completed only 14 requests. The unfiltered endpoint had a 21.80-second median and a 25.65-second maximum. Purchase search completed roughly 100 requests at 98 ms median and 200 ms p95. [First sustained metrics](../apps/web-pos/test-results/core-pos-sustained/core-pos-load-sustains-mix-46b7f-OS-traffic-for-five-minutes/core-pos-sustained.json)

PostgreSQL showed the unfiltered statement active for up to 23.59 seconds with zero blockers. The plan estimated one matching row where there were 2,000 orders and ran the item aggregate 2,000 times while joining it back to the matched orders. Disabling JIT left the same loops. The query now aggregates starting from the matched headers, retaining orders with no item lines and avoiding the join back. On the same seeded business, `EXPLAIN ANALYZE` recorded 23.09 seconds before the rewrite and 51.17 ms after it, with one pass through the aggregate. [Original plan](../apps/web-pos/test-results/core-pos-sustained/purchase-list-plan.json) [Rewritten plan](../apps/web-pos/test-results/core-pos-sustained/purchase-list-plan-rewritten.json)

The first two full-catalog requests took 9.88 and 10.49 seconds. The slower one spent 10.38 seconds waiting for response headers, 65 ms transferring the body and 50 ms decoding it. An isolated catalog plan measured 1.89 seconds and showed per-product image lookups and per-variant option and cost subqueries across 10,001 products and 12,501 variants. That plan explains the recurring catalog cost. The exact cause of the two initial spikes remains unconfirmed. The simulator recorded both tuple and transaction-ID lock waits during the shared-stock workload. Checkout delays were overwhelmingly before response headers, with a 696 ms p95 in the initial sustained run. [Catalog plan](../apps/web-pos/test-results/core-pos-sustained/catalog-plan.json)

The same workload passed after the rewrite. It completed 2,878 requests in 300.79 seconds without an HTTP failure. PostgreSQL reconciled 2,388 new sales, 2,388 cash payments totaling ৳238,800, and 2,612 units remaining. The unfiltered reader reached its target of 100 requests. Host CPU busy time had a 30% median and 95% sampled maximum. [Final sustained metrics](../apps/web-pos/test-results/core-pos-sustained-rewrite/core-pos-load-sustains-mix-46b7f-OS-traffic-for-five-minutes/core-pos-sustained.json)

| Endpoint | Initial sustained median / p95 | Final sustained median / p95 | Final maximum |
| --- | ---: | ---: | ---: |
| Checkout | 178 / 696 ms | 79 / 381 ms | 935 ms |
| Purchase list, unfiltered | 21,804 / 25,645 ms | 59 / 122 ms | 437 ms |
| Purchase search | 98 / 200 ms | 75 / 116 ms | 149 ms |
| Full catalog | 1,553 / 2,185 ms | 838 / 6,274 ms | 8,918 ms |
| Full sales history | 926 / 1,329 ms | 646 / 806 ms | 1,231 ms |
| Receiving items | 402 / 594 ms | 263 / 358 ms | 512 ms |

The catalog maximum spent 8.86 seconds waiting for headers, followed by 26 ms transfer and 35 ms JSON decode. Its slower requests were concentrated in the first minute, when it completed 10 reads. Each later minute completed 20 reads, with per-minute p95 between 879 ms and 1.13 seconds. The p95 across all five minutes increased despite a faster median. Database sampling recorded active work without lock waits during some of those first-minute catalog requests. PostgreSQL recorded an automatic statistics refresh for `inventory_stock` at 14:33:08 Dhaka time. The request spanning that refresh took 8.92 seconds. The next request took 943 ms and later readings stayed near that level. This timing supports a planner-statistics hypothesis after bulk fixture insertion. The harness did not capture a plan from before the refresh, so causation is unconfirmed. The full catalog, sales history and receiving responses still reached 9.25 MB, 12.88 MB and 7.74 MB respectively.

### Catalog latency after the reader rewrite

The catalog now reads products, variants, location stock, preferred images, options and authorized cost data as separate tenant-scoped sets in one read-only PostgreSQL snapshot. It combines the sets by ID in the service. This eliminates per-row SQL subqueries and avoids joining whole-tenant result sets based on potentially stale row estimates. Cashier catalog requests skip both purchase-cost queries. Owner cost still uses all locations and the stock quantity uses the selected location.

The same five-minute test on a fresh `ezpos_test` business completed 2,886 requests in 300.19 seconds with zero HTTP failures. PostgreSQL reconciled 2,386 sales and 2,386 cash payments totaling ৳238,600, leaving 2,614 units of the shared item. All five readers completed 100 requests each. The catalog completed 20 reads in each minute, including the first. [Catalog rerun metrics](../apps/web-pos/test-results/core-pos-sustained-catalog/core-pos-load-sustains-mix-46b7f-OS-traffic-for-five-minutes/core-pos-sustained.json)

| Catalog metric | Previous sustained run | After the rewrite |
| --- | ---: | ---: |
| Median | 838 ms | 299 ms |
| p95 | 6,274 ms | 414 ms |
| Maximum | 8,918 ms | 568 ms |
| First-minute p95 | 8,918 ms with 10 samples | 379 ms with 20 samples |

The catalog response remained 9.25 MB. The slowest request spent 478 ms waiting for headers, 43 ms transferring data and 47 ms decoding it. Checkout p95 was 386 ms, and the purchase-list and purchase-search p95 values were 137 ms and 97 ms. Remote transfer time and the cost of multiple database round trips on production infrastructure remain unmeasured.

### Ten-minute production-build workload

The test used the built API and served a production Vite build on loopback, with eight cashier streams and five readers against a fresh `ezpos_test` tenant. Initial volume was unchanged from the five-minute run. Each cashier targeted one sale per second against the shared variant, and each reader targeted one request every three seconds. The load drivers made authenticated API requests. The first ten-minute run overlapped with the separate Narrator and Edge session on the same host. Background jobs and outgoing providers were disabled.

The first run completed 4,654 requests in 601.23 seconds without HTTP failures. All 3,658 checkouts reconciled to 3,658 payments totaling ৳365,800, with 1,342 units remaining. The shared machine reached 100% sampled CPU utilization. During the 8.995-second checkout, four PostgreSQL samples caught tuple and transaction-ID lock waits. The oldest sampled transaction-ID wait was 6.73 seconds. These waits overlapped with high CPU use and the shared-stock workload. The telemetry groups sessions by wait type and lacks request IDs for exact attribution. [Ten-minute shared-host measurements](../apps/web-pos/test-results/core-pos-production-like/core-pos-load-sustains-mix-46b7f-OS-traffic-for-five-minutes/core-pos-sustained.json)

The isolated rerun completed 5,751 requests in 600.05 seconds with zero HTTP failures. It reconciled 4,752 sales and payments totaling ৳475,200, with 248 units remaining. Throughput was 7.9 sales per second against the eight-per-second offered rate, compared with 6.1 on the shared host. Host CPU was 29% at the median and 98% at peak, compared with 54% and 100% in the shared run. The slowest isolated checkout spent 2.355 seconds waiting for response headers. The two PostgreSQL samples it overlapped showed tuple and transaction-ID waits and 94–98% host CPU. The combination is consistent with contention on the shared SKU during a CPU spike. It does not identify the exact blocking statement. [Ten-minute isolated measurements](../apps/web-pos/test-results/core-pos-production-isolated/core-pos-load-sustains-mixed-core-POS-traffic/core-pos-sustained.json)

| Endpoint | Shared-host p95 / max | Isolated p95 / max |
| --- | ---: | ---: |
| Checkout | 2,417 / 8,995 ms | 584 / 2,359 ms |
| Catalog | 2,130 / 3,325 ms | 407 / 889 ms |
| Sales history | 3,037 / 4,286 ms | 949 / 1,744 ms |
| Purchase list | 1,420 / 2,578 ms | 111 / 518 ms |
| Purchase search | 896 / 2,028 ms | 113 / 376 ms |
| Receiving items | 2,109 / 3,164 ms | 351 / 630 ms |

This completes the local production-build workload at the measured scale. The production build succeeded with bundle warnings. Playwright reported a pass for both load tests. The shared run’s Windows teardown was stopped after the result. Remote network latency, multiple API replicas and deployment resource limits were outside these single-host runs.

## Checks that require external equipment or test accounts

The scanner, printer, drawer and physical payment terminal checks below are skipped for this audit. The provider and external service checks remain pending. The setup column records what is needed if those checks are run later.

| Check | Required setup | What can be checked locally |
| --- | --- | --- |
| Physical barcode scanner | A scanner configured as a keyboard wedge, with sample product, repeated, and GS1 or scale labels for the scanner formats in use | Keyboard and scanner timing simulation, barcode parsing, and cart/receiving updates |
| Receipt and barcode label printing | The actual thermal receipt and label printers, the intended Windows driver or supported connection, and the paper or labels used at the store | Print preview, receipt data, barcode rendering and generation, and printer-error UI |
| Automatic and manual drawer opening | A test register, a paired hardware bridge or supported WebUSB printer, and the cash drawer connected to the printer | Drawer permissions, register ledger, and command outcomes with simulated adapters |
| Hosted card and verified Bangla QR | An SSLCommerz sandbox merchant with the required methods enabled, a browser or compatible payment app, and a callback reachable from that sandbox and routed to the isolated test backend | Local tender recording, API validation and simulated provider outcomes |
| Card entered from a separate payment terminal | The supported test terminal and acquirer test card or setup when verifying the physical payment itself | Recording the terminal reference and checking sale, receipt and ledger totals |
| Purchase order or receipt delivery by email | A test Resend key, an approved test sender and a controlled recipient mailbox | Email preview, PDF attachment creation, and console-provider dry runs |
| Purchase order or receipt delivery by WhatsApp | A signed-in test WhatsApp account and controlled recipient for the click-to-chat flow | Link generation, message text, and the app's prepared/opened/sent workflow |
| Product image upload | An isolated S3-compatible bucket, such as a local MinIO instance, with test credentials and browser access to the signed upload URL | Form behavior, failed uploads, and metadata registration with stubbed storage |

## Production gates and scoring

Score each page out of 100 across six dimensions. Functional reliability is worth 25 points, financial or inventory business logic 25, UI/UX 15, performance 15, security 15, and accessibility 5. Award points against representative verified acceptance cases for each dimension. Report dimensions with missing meaningful coverage as unverified and exclude them from any claimed 100-point total. Each page is currently **unscored out of 100** because verification is incomplete. The page table states the evidence available for scoring once coverage is complete.

- For a future release, apply the approved request-key migration before releasing the frontend that sends the key. API integrations should persist their UUID and reuse it with the original payload, signed-in user, location, and endpoint on retries. In the POS, the saved request survives a reload of the same browser tab. Integrations that omit the UUID retain their previous behavior.
- Extend assistive-technology coverage to additional screen readers and browsers if they are part of the release support matrix.
- Provider sandbox payments, external delivery and live image storage remain pending. Physical scanners, receipt and label printers, cash drawers and payment terminals were skipped for this audit.
- Deployment-environment latency verification is out of scope. The ten-minute production-build runs used one synthetic tenant and loopback traffic. Catalog response size remains 9.25 MB.
