# Phase 08 — Device identity and access

15 December 2026 · Identity and SaaS · Development verification

## What ships in this phase

The [web checkout](phase-07-web-checkout.md) retains its existing HttpOnly refresh cookie. The [installed app API](../../apps/api/src/modules/auth/device.routes.ts) authenticates against the same user, membership and subscription. Installed access tokens are accepted only by the installed status and reporting endpoints. They cannot post a sale or open a drawer. No billing changes, database migrations, production enrollment or native sales were enabled.

| Identity | Lifetime and controls |
|---|---|
| Installation | The host provisions one UUID and a random 32-byte key in protected non-roaming storage. A password is used only at sign-in. |
| User session | One web or installed session per sign-in. Installed access lasts 10 minutes. A rotating secret has a fixed 30-day maximum life. Session revocation, password resets and disabled accounts apply on the server. |
| Paired till | A manager issues a single-use station code for an active terminal at one branch. The server binds the installation and a fresh pairing nonce for up to 90 days. Station replacement, expiry or revocation invalidates earlier credentials. |
| Cash register | A separate shift owns cash. Pairing and signing in do not start a shift. An owner can request a branch count of completed sales without a terminal. |

## Deployment and fallback

1. Deploy the backend first. New browser builds require a fresh readiness response identifying the current user, branch, terminal authorization, sale permission and subscription deadline. Reconnect before preparing offline checkout. An old offline snapshot cannot establish missing authority. Existing queues keep their original keys and destination.
2. Leave `EZPOS_NATIVE_ENROLLMENT` unset for ordinary deployments. In an isolated pilot, setting it to `true` on the intended API allows sign-in. Disabling it again and restarting that API pauses new installed sign-ins. Existing installed sessions can still refresh until revoked or expired. Browser sign-in stays available.
3. Under **Settings → Hardware → Review my installed apps**, sign out the affected session on its original server. A manager can revoke the entire PC assignment separately. A disconnected device learns of revocation on reconnect or loses offline access at expiry, whichever comes first.
4. Before replacing a PC, freeze the old device and review its unsent receipts. The server checks open shifts, unused allocated units and unresolved conflicts at replacement code issue and redemption. A manager must check work still isolated on the old device. Reconcile by original operation ID. Keep unknown balances quarantined. Deactivation and moving invalidate unused assignment codes.
5. In SaaS plan administration, **Max active POS terminals** is optional. Blank leaves existing plans uncapped. Creation, bridge creation and reactivation share a serialized limit check. Sync agents and reporting sessions consume no slots. A downgrade blocks additional active terminals at the limit and leaves existing tills and history intact. The count is local to each authoritative database. A fleet-wide cap across independent offline shop servers requires centrally assigned slots before offering that guarantee.

## Installed app contract

The [host adapter](../../packages/pos-core/src/access/installed.ts) expects a protected vault, a clock that advances through suspension and restarts, and a transport pinned to one trusted HTTPS origin. Do not forward credentials during redirects or include them in logs, renderer messages, receipts or queued operations. Implement the real platform vault and trusted clock in each native host before using it. The development tests use a controlled vault and clock.

All paths below start at `/api/auth/device`. The server wraps successful responses in `data`.

| Request | Behavior |
|---|---|
| POST `/login` | Supply email, password, platform, installation UUID and key, business, location and terminal. Include the station code for first assignment. Use a null terminal for owner reports. |
| POST `/refresh` | Send the same binding and current refresh secret. Rotation replaces the stored digest atomically. A concurrent replay cannot win twice. Recheck the current account, shop generation, location, role, mode, subscription and station. |
| GET `/status` and `/report` | Verify the installed bearer and the current server-side session. Only an owner reporting session can retrieve the scoped completed-sale count. |
| POST `/logout` | Clear local credentials and revoke the matching refresh secret. If disconnected, confirm remote sign-out through the web session list. |
| GET `/sessions` and POST `/revoke` | Browser account access only. List the user's own installed sessions or revoke one by session ID. |

The read-only snapshot includes installation, operator, business, location, destination and terminal. The host records the last trusted time and blocks offline use after clock rollback, even across restart. A successful online verification is required to recover. The deadline is the earliest of four hours, business midnight, station expiry, store access expiry, session expiry and subscription access expiry. A read-only subscription grants no offline use. Native sales remain disabled. Enforcing earlier shift and stock deadlines and atomic cash and stock budgets is still required under the [approved internal pilot rules](checkout-ownership.md).

## Verification

Tests used disposable PostgreSQL databases, simulated payments and local cloud and shop processes. Counts exclude repeated runs.

| Check | Result |
|---|---|
| Backend regression and installed access | 140 regression tests and 6 [device tests](../../apps/api/src/test/deviceSessions.integration.test.ts) passed. The mode-switch test verifies the manager review and preserves the same product ID. |
| Paired servers | 31 passed across cloud and two shop databases, including permission removal, expiry, revocation, interrupted uploads and recovery. |
| Shared, POS and website | 17 shared checks, 669 POS tests and 55 website tests passed. Backend compilation and both web TypeScript checks passed. |
| Browser | 43 checkout, queue and SaaS checks passed with shared checkout, plus one competing-cart check across two API processes and one [installed session revocation check](../../apps/web-pos/e2e/device-access.spec.ts). The bound-register offline test also passed with installed sign-in enabled. |

The installed client contract has been exercised in software. Actual desktop and mobile secure storage, real hardware and disconnected native checkout remain unverified. Phase 09 has not started.
