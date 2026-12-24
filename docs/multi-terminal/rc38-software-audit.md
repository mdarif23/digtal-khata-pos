# RC.38 software audit

Reviewed on 23 December 2026 in the isolated lab against RC.37 commit `a0ca91ea29fcb93c8f1741bbb0ad5f63dd070d95` and the two dependency corrections below. The existing website has an outstanding development toolchain risk. Production rollout and hardware acceptance remain on hold.

## Dependency inventory

Extracted all 18 committed npm manifest and lockfile inputs into a separate directory. Checked their SHA-256 values again after running npm 11.7.0 under Node 26.13.0. Each of the seven npm lockfiles received a full `npm audit --package-lock-only --ignore-scripts` and a second audit with `--omit=dev`. Counts represent flagged package names per report. This inventory covers npm packages, excluding Android SDK, Gradle, JDK, OS and peripheral firmware.

| Lockfile scope | RC.37 full | RC.37 runtime | RC.38 result |
| --- | ---: | ---: | --- |
| Workspace, including POS, backend, contracts and core | 1 high | 1 high | Clean follow-up audit after the workspace update |
| Windows desktop | 0 | 0 | Unchanged |
| Android | 0 | 0 | Unchanged |
| Hardware bridge software | 0 | 0 | Unchanged, no hardware connected |
| Storefront | 1 critical | 0 | Clean full and runtime audits after the lockfile patch |
| Website | 3 critical and 9 moderate | 0 | Open developer tooling risk, separately tracked below |
| Example Next.js storefront | 0 | 0 | Unchanged |

- **Workspace.** The Recharts dependency tree included `es-toolkit` 1.43.0. The RC.38 workspace resolves 1.54.0, beyond the affected interval ending before 1.53.1. The follow-up report in `workspace-patched-audit.json` contains zero findings. [GHSA-mc5p-3gj7-h877](https://github.com/advisories/GHSA-mc5p-3gj7-h877)
- **Storefront.** Vitest's Vite peer was 8.3.5. The first patched 8.3 release is 8.3.7. The replacement matched npm registry integrity and tarball metadata. Its updated lock includes compatible Rolldown 1.2.19 bindings and optional development dependencies. The manifest stayed identical. Every changed or added entry is marked for development. [GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)
- **Storefront verification.** In an isolated copy without a shop configuration, `npm ci --ignore-scripts` installed 85 packages. `npm ls --all` passed. With npm offline and telemetry disabled, 19 tests passed across seven files and `tsc --noEmit` passed. Only the tested `ezPosStorefront/package-lock.json` was copied back. SHA-256 `abac6cfad0e086469eb9c304e1872ad7506523878fd8c26ca2051f719e9be2fb`.
- **Open website risk.** The three critical findings concern Vitest, Tinypool and cross-spawn. The nine moderate findings affect the TypeScript ESLint chain, Vitest mocker, minimatch and semver. All affected nodes are development dependencies. The unrelated local website lockfile removes only 13 optional Linux Rollup libc selectors, with identical package versions. Neither website file was changed during this audit. Avoid exposing development servers and running untrusted tests. Before qualifying website tooling, move from `vitest ^3.2.4` to a compatible patched major, targeting at least 4.1.12 on the v4 line for both Vitest and its mocker. Regenerate the website lockfile separately, verify patched transitives and repeat website tests, lint and both audits. [Vitest advisory](https://github.com/advisories/GHSA-82fw-gwwq-j7x9) [Mocker advisory](https://github.com/advisories/GHSA-qxg6-89mg-rqv8)

## Versioned contracts and defaults

- The [checkout v1 schema](../../packages/contracts/src/checkout/v1.ts) separates the wire request, coerced API input, sale acknowledgement and error envelope. The [web cart](../../apps/web-pos/src/features/pos/schemas/cart.schema.ts) extends the wire schema. The [sales API](../../apps/api/src/modules/sales/schemas/sales.schema.ts) consumes the input schema. [Contract tests](../../packages/contracts/test/checkout.test.mjs) cover date compatibility, precision, discount and commission rules and incomplete acknowledgements. [Web fixtures](../../apps/web-pos/src/features/pos/schemas/checkoutContract.test.ts) check serialized input. Keep support for older payloads when deploying a newer reader.
- [Web checkout](../../apps/web-pos/src/features/pos/checkout/prepare.ts) defaults to compare mode. It returns the legacy request and reports a generic difference if the shared mapper disagrees. Explicit shared mode selects the shared request. [The outbox tests](../../apps/web-pos/src/features/pos/offline/offlineStore.test.ts) retain unsupported future entries for review.
- Probed [server configuration](../../apps/api/src/config/env.ts) with an empty dotenv file and synthetic credentials. All 50 native, platform and enrollment switches were off when unset and with the string `1`. The exact string `true` enabled each. The default runtime was cloud, operation receipts were off, event sender was automatic and sync and receipt destinations were empty. Explicit cloud plus enabled sync and invalid receipt mode were both rejected. Enabling sync with no explicit runtime selected store. Lab feature settings must stay scoped to the isolated processes.

## Checkout and recovery review

- [Register operations](../../apps/api/src/modules/auth/registerOperations.ts) bind an operation to its original installation, merchant, branch, terminal and user. Commit and recovery take the same transaction lock. An early negative recovery fences the key. The [shared journal](../../packages/pos-core/src/register.ts) validates amounts, count totals, allocation receipts and closing arithmetic. The [count scenarios](../../apps/api/src/test/qualifyRegisterCounts.ts) cover stale manager-reopened shifts, replay and a competing web close.
- [Android draft storage](../../apps/mobile/src/platform/basketDraft.ts) restricts restoration to plain walk-in rows in scope and shift, compares close windows and retires the draft on durable checkout transitions. It excludes contact, tender, pricing approval and tracked-product details. [Windows recovery](../../apps/web-pos/src/features/pos/components/pos/WindowsRecovery.tsx) exposes status counters and a save failure indicator. Review protected operations on the originating register before attempting replacement work.
- The stock age indicator warns at five minutes. It grants no inventory authorization. Preserve offline reservations through retry, retain uncertain payments and reconcile against server receipts. The [RC.37 report](rc37-recovery-and-shift-reconciliation.md) records the preceding crash and blind close drills. RC.38 execution evidence is tracked separately.

## Evidence

The local folder `EZPOS_QA_EVIDENCE/38/audit` contains baseline and corrected audit reports, the storefront patch and verification logs, the website comparison and the synthetic configuration probe. Verified 31 entries in `audit-hashes.json` with manifest SHA-256 `841c9aa6f530d29d56832f3b1e51c1b0449385582c8dcdea862d00af1e6d5118`. The audit does not restore historical evidence or authorize any deployment.
