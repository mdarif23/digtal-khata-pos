# Phase 13.3 daily reconciliation · lab-20261216-1305

**Isolated lab only. Production rollout remains on hold.** Each group completed three simulated closes. Physical and merchant validation remain deferred.

## Money and recovery

Amounts are BDT. Each row shows activity since the preceding close in that group. Cash excludes opening floats and includes cash refunds as outflows. Due and pending work are closing balances. An empty queue has no oldest age. Recovery is the measured exercise interval in milliseconds. A dash means no applicable measurement.

| Group | Close | Drawers | Sales | Gross | Paid | Refunds | Net cash | Due | Pending | Oldest ms | Recovery ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Windows | 1 | 1 | 1 | 100 | 100 | 0 | 100 | 0 | 0 | — | 1697 |
| Windows | 2 | 1 | 1 | 100 | 100 | 0 | 100 | 0 | 0 | — | 1646 |
| Windows | 3 | 1 | 1 | 100 | 100 | 0 | 100 | 0 | 0 | — | — |
| Android simulation | 1 | 1 | 1 | 100 | 100 | 0 | 100 | 0 | 0 | — | 93 |
| Android simulation | 2 | 1 | 1 | 100 | 100 | 0 | 100 | 0 | 0 | — | — |
| Android simulation | 3 | 1 | 1 | 100 | 100 | 0 | 100 | 0 | 0 | — | — |
| LAN pair | 1 | 2 | 2 | 200 | 200 | 0 | 200 | 0 | 0 | — | 10453 |
| LAN pair | 2 | 2 | 2 | 200 | 200 | 0 | 200 | 0 | 0 | — | 9871 |
| LAN pair | 3 | 2 | 2 | 200 | 200 | 0 | 200 | 0 | 0 | — | 8385 |
| Web and storefront | 1 | 1 | 3 | 300 | 200 | 0 | 200 | 100 | 0 | — | — |
| Web and storefront | 2 | 1 | 0 | 0 | 0 | 100 | -100 | 100 | 0 | — | 55 |
| Web and storefront | 3 | 1 | 1 | 100 | 100 | 0 | 100 | 100 | 0 | — | — |

## Stock and online reservations

Confirmed, released, sold and returned units show activity during each interval. The last three columns are closing balances. The cloud reserves the LAN budget for shop use. Those units are included in on-hand stock and excluded from online holds.

| Group | Close | Confirmed | Released | Sold | Returned | Online holds | LAN budget | On hand |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Windows | 1 | 0 | 0 | 1 | 0 | 0 | — | 9 |
| Windows | 2 | 0 | 0 | 1 | 0 | 0 | — | 8 |
| Windows | 3 | 0 | 0 | 1 | 0 | 0 | — | 7 |
| Android simulation | 1 | 0 | 0 | 1 | 0 | 0 | — | 2 |
| Android simulation | 2 | 0 | 0 | 1 | 0 | 0 | — | 1 |
| Android simulation | 3 | 0 | 0 | 1 | 0 | 0 | — | 0 |
| LAN pair | 1 | 0 | 0 | 2 | 0 | 0 | 11 | 11 |
| LAN pair | 2 | 0 | 0 | 2 | 0 | 0 | 9 | 9 |
| LAN pair | 3 | 0 | 0 | 2 | 0 | 0 | 7 | 7 |
| Web and storefront | 1 | 1 | 1 | 3 | 0 | 0 | — | 0 |
| Web and storefront | 2 | 0 | 0 | 0 | 1 | 0 | — | 1 |
| Web and storefront | 3 | 0 | 0 | 1 | 0 | 0 | — | 0 |

Opening units were 10 for Windows, 3 for Android, 13 for the LAN pair and 3 for the mixed branch. The mixed branch retained one unpaid BDT 100 delivery order. The second drawer opening in that branch supplied BDT 100 for the refund.

## Local evidence

| Capture | Passed | SHA-256 |
|---|---:|---|
| close133windows.log | 11 | `212cdf36a33f08b0e7c0b308c9403a3e851128539abae93a92f426f86038edcd` |
| close133pilot.log | 2 | `57eb7111035990ada982a757212aafd479a36dfa5a4c93b3da84ba845341c2cb` |
| close133lan.log | 4 | `af9b519c9932f8c8276f48f57c18b0df27589eceae21b9b89e36bbd25c1141b8` |

See the [pilot record](phase-13-pilot.md#phase-133-reconciliation) for outage definitions and scope.
