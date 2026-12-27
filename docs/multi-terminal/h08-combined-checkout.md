# H08 combined Windows checkout

**Passed on 2026-12-26 in the isolated lab. Production rollout remains on hold.**

This run completes the combined-device check listed in the
[initial H08 report](h08-windows-hardware.md). The operator approved each
physical step separately. A simulated rehearsal ran first on a different
shop and terminal.

## Attended checkout

The packaged Windows POS ran on Electron 44.10.1 with a temporary profile,
an isolated API and a disposable PostgreSQL shop. The lab harness restricted
output to the approved printers, paused between steps and allowed one
dispatch per operation. The operator performed the wireless scan. The
harness operated the cashier controls. No real money changed hands.

| Step | Verified result |
| --- | --- |
| Label | The RP4xx on USB002 printed one clear 50 × 38 mm H08 Combo widget sticker within the edges. |
| Scan | The operator scanned the new sticker into the packaged POS. The app received `50381241` with one Enter and added one item at ৳100.00. |
| Cash | The register confirmed one ৳100.00 lab cash payment. The paired bridge sent one drawer pulse through the RONGTA on USB001. The operator saw one opening and no printout. |
| Receipt | After the operator closed the drawer, the RONGTA reported roll status 18. The POS sent one original 80 mm receipt. The operator confirmed the item, total and clean cut. The drawer stayed closed and no extra label printed. |

## Reconciliation

Lab business 15, terminal 2, sale 10 and invoice `INV-2026-000001` identify
the attended transaction. PostgreSQL recorded one sale, one accepted
receipt, one cash payment and one register posting. Variant 21 went from
10 units to 9. Drawer command 2 completed once. The drawer request ID
matched the SQLite journal, which had one receipt and no pending checkout.

All 15 Chromium web checkout and recovery tests passed. The lab used
temporary printer assignments and a test-only launcher. Signed installation,
production settings and rollout remain outside this result.
