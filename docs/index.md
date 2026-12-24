# ezPos documentation

Start with the [repository guide](../README.md) for setup and tests.
See the [repository map](architecture/repository-map.md) for ownership,
the [A01–A03 record](architecture/a01-a03.md) for baseline and CI results,
[A04](architecture/a04.md) for shared checkout and native client checks,
[A05](architecture/a05.md) for web feature interfaces,
[A06](architecture/a06.md) for checkout ownership and recovery validation,
[A07](architecture/a07.md) for Windows and Android feature modules and upgrade tests,
[A08](architecture/a08.md) for infrastructure and recovery, and
[A09](architecture/a09.md) for application moves.
The [architecture plan](architecture/implementation-plan.md) sets the
order of changes. Use the [validation guide](architecture/validation.md)
to check the current revision. Historical results describe earlier builds.

## Operating guides

| Task | Guide |
| --- | --- |
| Configure the hosted stack | [Deployment](DEPLOYMENT.md), [storefront and tenant domains](STOREFRONT-DEPLOYMENT.md), [security](SECURITY.md) |
| Run a shop server | [Local server](../infrastructure/local-server/README.md), [data ownership](multi-terminal/checkout-ownership.md), [recovery objectives](multi-terminal/phase-12-recovery-and-limits.md) |
| Restore shop data | [Backup and restore](backup-restore/README.md), [limitations](backup-restore/KNOWN_LIMITATIONS.md) |
| Operate a checkout | [Barcodes](barcode-module/README.md), [pricing](percentage-pricing/operator-and-release-guide.md), [shifts](multi-terminal/phase-13-shift-guide.md) |
| Manage stock | [Inventory health](inventory-health.md), [batches](batch-operator-guide.md), [transfers](stock-transfers.md) |
| Manage an online shop | [Online store operations](ONLINE-STORE-OPERATIONS.md), [integrations](INTEGRATIONS-OPERATIONS.md) |
| Build integrations | [Developer guides](developer/README.md), [Next.js example](../examples/nextjs-storefront/README.md), [PHP example](../examples/php-storefront/README.md) |

## Plans and implementation history

Older reports and code comments use these former root filenames.
Source paths in those records refer to the repository at the time.

| Original document | Subject |
| --- | --- |
| [P3_ADVANCED_FEATURES_PLAN.md](roadmap/P3_ADVANCED_FEATURES_PLAN.md) | Advanced features and [phase reports](p3-advanced-features/) |
| [P5_P6_PLAN.md](roadmap/P5_P6_PLAN.md) | Translation and frontend migration |
| [POS_GAP_CLOSURE_TRACKER.md](roadmap/POS_GAP_CLOSURE_TRACKER.md) | Checkout gap tracker |
| [RECEIPT_INVOICE_IMPLEMENTATION.md](features/receipts/RECEIPT_INVOICE_IMPLEMENTATION.md) | Receipts and invoices |
| [SMART_PROCUREMENT_IMPLEMENTATION.md](features/procurement/SMART_PROCUREMENT_IMPLEMENTATION.md) | Procurement |
| [Hosted storefront plan](../.zcode/plans/plan-session_fb8a0ca9c16adcff87b9ceb75625def4.md) | Original design recorded by the planning tool |

## Register release records

| Revision | Reports |
| --- | --- |
| RC.1–6 | [Lab qualifications](multi-terminal/release-candidate-lab.md), [RC.6 manifest](multi-terminal/rc6-baseline.json), [legacy recovery record](multi-terminal/legacy-windows-recovery.md) |
| RC.7–12 | [Feature comparison](multi-terminal/rc7-parity.md), [holds](multi-terminal/rc8-holds-and-quotations.md), [native checkout](multi-terminal/rc9-native-checkout.md), [Windows](multi-terminal/rc10-windows-checkout.md), [Android customers](multi-terminal/rc11-android-customers.md), [customer payments](multi-terminal/rc12-customer-payments.md) |
| RC.13–18 | [Pricing](multi-terminal/rc13-native-pricing.md), [adjustments](multi-terminal/rc14-adjusted-checkout.md), [offline pricing](multi-terminal/rc15-offline-pricing.md), [delivery](multi-terminal/rc16-counter-delivery.md), [weighted sales](multi-terminal/rc17-weighted-checkout.md), [weighted baskets](multi-terminal/rc18-weighted-baskets.md) |
| RC.19–25 | [Baskets](multi-terminal/rc19-advanced-baskets.md), [split delivery](multi-terminal/rc20-split-delivery.md), [verified quotations](multi-terminal/rc21-verified-quotations.md), [packs](multi-terminal/rc22-packaged-quotations.md), [returns](multi-terminal/rc23-checkout-returns.md), [multiple lines](multi-terminal/rc24-multiple-lines.md), [partial exchanges](multi-terminal/rc25-partial-exchanges.md) |
| RC.26–32 | [Exchanges](multi-terminal/rc26-tracked-exchanges.md), [customer payments](multi-terminal/rc27-tracked-customer-payments.md), [verified payments](multi-terminal/rc28-tracked-verified-payments.md), [delivery](multi-terminal/rc29-tracked-delivery.md), [overrides](multi-terminal/rc30-tracked-price-overrides.md), [pack exchanges](multi-terminal/rc31-tracked-pack-exchanges.md), [partial returns](multi-terminal/rc32-partial-tracked-returns.md) |
| RC.33–37 | [Quotations and receipts](multi-terminal/rc33-quotations-and-receipts.md), [returns and voids](multi-terminal/rc34-returns-exchanges-and-voids.md), [tenders](multi-terminal/rc35-tender-and-pricing-controls.md), [cashier tools](multi-terminal/rc36-cashier-tools.md), [shift reconciliation](multi-terminal/rc37-recovery-and-shift-reconciliation.md) |
| RC.38 | [Feature review](multi-terminal/rc38-feature-review.md), [failure drills](multi-terminal/rc38-failure-drills.md), [audit](multi-terminal/rc38-software-audit.md), [qualification](multi-terminal/rc38-final-software-qualification.md) |

The manifest records expected contents. It does not establish the
availability of the original RC.6 or retired profiles. Keep private
evidence, subsequent backups and credentials outside these guides.

## Checking changes

Run `node scripts/check-docs.mjs` and `node --test scripts/check-docs.test.mjs`
from the repository root. The [checker](../scripts/check-docs.mjs) covers
active entry points, local Markdown links and repository paths. Run the
separate developer-guide generation checks before publishing downloads.
