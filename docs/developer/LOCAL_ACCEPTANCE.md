# English documentation acceptance

15 December 2026 · Local checkout · Edition 1.0.0

## Coverage and verification

| Phase | Implemented and checked |
| --- | --- |
| PDF-0 | Matched Express storefront methods and routes to 22 published operations, 15 v2 and 7 v1. The source generator checked route permissions. Matched 47 event names across the webhook specification, AsyncAPI, schema and samples. |
| PDF-1 | Shared topic definitions supply the complete edition, individual guides and portal index. Verified one reference entry per operation and event. |
| PDF-2 | A4 layout, original cover illustration, headings, internal contents links, running page numbers, screen captures and code. Reviewed representative pages visually with Poppler and rendered every page with PDFium. |
| PDF-3 | Created six files with clickable contents, outlines, PDF tags and checksums. Tested missing sources, overflow and corrupt archive detection. |
| PDF-4 | Tested POST request examples against required fields, basic types and supported enumerations. The HTTP references label selected response fields. Examples are illustrative excerpts. |
| PDF-5 | Tested onboarding against the synthetic setup UI. The storefront suite confirmed sample stock, order submission, reset and isolation. |
| PDF-6 | Ran the printed Node checkout with controlled responses and checked JavaScript, PHP and Laravel snippet syntax. Browser fixtures tested 88 API explorer previews. |
| PDF-7 | Confirmed event coverage and tested the signed PHP, Python, Node, Express and Next.js examples. The two PostgreSQL storefront and webhook suites passed 45 tests in total. |
| PDF-8 | 18 WooCommerce tests passed, including a disposable WordPress 7.2 and WooCommerce 11.3.2 SQLite shop with real REST controllers. Covered variation retry, orders, cancellation and partial offline refunds. REST authentication and transport were simulated. |
| PDF-9 | Checked public downloads, previews, search by endpoint, event and error number, empty results, copy, partial requests, unavailable downloads and checksum equality in Chromium. |
| PDF-10 | Account fixtures confirmed the PDF entry points, chapter links and dashboard behavior. A mobile tap target finding was corrected and the accessibility checks passed on rerun. |
| PDF-11 | Built fresh candidates, validated the public archive and tested changed content, a second test version, simulated disk failure and damaged files. The CI job is configured. No hosted run was triggered. |
| PDF-12 | PDFium rendered all 189 pages across the six files. Poppler recognized tags in all six. Page count, detectable blank pages, margin bounds, internal destinations, bookmarks and tagged objects were checked. Latest downloads revalidate. Archived links use immutable caching. |
| PDF-13 | 54 website tests, 4 Python test cases, the Node checkout fixture, TypeScript, targeted website lint, the optimized Next.js build and Chromium tests passed locally. The test PostgreSQL database was removed and the private cluster stopped. |

## Files

| Guide | Pages |
| --- | ---: |
| Complete developer guide | 91 |
| Merchant quick start | 8 |
| Storefront API reference | 37 |
| Webhooks | 36 |
| WooCommerce | 9 |
| Launch checklist | 8 |

## Limits

The first edition uses the repository's example public website origin, `https://ezpos.com`. Confirm the intended production domain before release. Internal application paths and static assets were checked locally. Public DNS, external callbacks, live payments, physical devices, printing on hardware, screen readers and formal PDF/UA conformance were not verified. Mobile testing used Chromium emulation. Edge exited on launch and local policy blocked a separate direct headless check. Firefox, Safari and Acrobat were not qualified. The controlled browser fixtures cover selected workflows and do not certify every third-party plugin, transaction or reader. No merchant data was needed and no external release was made.
