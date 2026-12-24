# Integrations access and recovery

## Choose how to sell

Select the business first. In Account → Integrations, verify its name, current mode and stock location. Business Operations in the portal and POS uses the same server review. A mode change applies across all branches.

| Change | What to do |
| --- | --- |
| Shop → both | Keep existing tills. Choose the WooCommerce stock location before connecting. |
| Shop → online | Finish held carts and open shifts, reconcile offline stock and conflicts, then sync every terminal. A warehouse is created if there are no active locations. |
| Both → online | Use the same counter checklist. Confirm pickup commitments. New counter sales and register openings stop. |
| Online → both | Keep the warehouse. Set up a shop, register and terminal for counter sales. |
| Online → shop | Complete the online shutdown below. Check counter setup before your first sale. |
| Both → shop | Complete the online shutdown. Existing tills, locations, sales history and balances stay in place. |

Enabling online selling with no active location creates one stock source, subject to the location limit. The combined mode creates a store. Switching back preserves existing inventory. Devices can have unsent sales that the server cannot see. The operator must sync and verify them.

### Close an online channel

1. Stop accepting orders at remote checkouts. Disconnecting ezPos leaves WordPress and its checkout running.
2. Review open orders, pickup and delivery commitments, unpaid balances and reservations. Finish or cancel work using the normal order and payment controls. Investigate any remaining stock holds.
3. Disconnect every WooCommerce link, including failed or paused links. Revoke unused REST credentials in WooCommerce. Archive every hosted site, including drafts. Keep any required exports before archiving.
4. Review the number of API keys and outgoing webhooks affected. Confirm the mode switch. Reopen the review if the business changed during this process.
5. Returning online leaves those credentials paused. Verify the destination, permissions, plan and expiry before individually resuming a key or endpoint.

## Who can do what

Full access means the subscription currently allows writes. An owner has wildcard permissions. Staff need the named permissions. Existing staff roles receive no automatic WooCommerce grant.

| Action | Permission | Other checks |
| --- | --- | --- |
| Read the operating summary | Active member | Only authorized lists and assigned active sources appear |
| Change the mode | `settings.edit` | Full access and current review, with terminal confirmation where applicable |
| Connect WooCommerce | `integrations.manage` | Full access, online mode, WooCommerce plan feature, available slot and assigned location. Paused and error links consume slots |
| Publish products, prices or stock | `integrations.manage` | Assigned store, active connection, online mode, plan access and export controls |
| Inspect or disconnect WooCommerce | `integrations.manage` | Assigned store. An owner can clean up legacy connections without a location |
| Issue or resume a live API key | `storefront.manage` | Full access, online mode, Storefront API feature, live-data confirmation and operator controls |
| List or revoke API keys | `storefront.manage` | Also available in read-only mode |
| Review hosted stores | `storefront.view` | The mode review also identifies blocking sites for settings editors |
| Manage hosted stores | `storefront.manage` | Hosted plan feature and store slots. Publishing requires online mode. Archive remains available for cleanup |
| Create or resume outgoing webhooks | `settings.edit` | Full access, online mode and advanced webhooks. Creation needs a free slot |
| List or remove endpoints | `settings.edit` | Read-only cleanup allowed. Delivery details require full access |

Business suspension and membership removal are separate from an expired subscription. Escalate suspension to an authorized platform administrator. Never send a secret, authorization header or unredacted request to support.

## Recovering an uncertain save

The portal assigns a random operation ID to channel writes. If the response is lost, it requests the status using the same account and business. Only the initiating member can read the receipt. Duplicate IDs are rejected. Receipts contain an action name, identifiers, HTTP status and timestamps. A missing or pending receipt does not prove that a remote change failed. Check the refreshed records and the destination before repeating any action. If a secret was lost, revoke or remove that credential and issue a replacement.

- Review with `GET /api/businesses/:businessId/operations` and use `operations.channels.impact.revision` in `PATCH /api/businesses/:businessId/mode`. Send `devicesSynced: true` only after checking the terminals. A stale review returns HTTP 409.
- Pass `?operationId=<uuid>` on a tracked channel action and check `GET /api/businesses/:businessId/channel-operations/:operationId`. Do not replay a write after a timeout. The receipt records the controller outcome. A worker or remote store can still fail afterwards.
- Follow [the API guide](STOREFRONT_API_GUIDE.md) for least-privilege access and credential rotation.

## Deployment checks

Apply migrations 0230 through 0232 in sequence after the preceding project migrations. Confirm the RBAC seed contains `integrations.manage`. Check staff assignments before enabling the new dashboard. Roll out the API before the portal and POS. Older clients can still submit a low-risk change without a revision. Terminal confirmation and suspending credentials always require a reviewed revision. Keep suspended credentials disabled during rollback. Restoring an older server that ignores suspension could reactivate access.

Use an isolated database named `ezpos_test` and the repository integration test guards. Test with synthetic data. Never point the integration suites at a merchant database. The browser fixture uses local mock responses. Merchant comprehension sessions, live provider checks and production rollout require separate evidence.

## Verification guide

Use local PostgreSQL with the guarded test database, the normal seed data and the repository test environment. Set `NODE_ENV=test` and `INTEGRATION_TESTS=1`. Never reuse credentials from a merchant environment. Both browser scripts require the backend and website dependencies plus a local Puppeteer browser.

| Working directory | Check | Scope |
| --- | --- | --- |
| ezPosBackend | `node --import tsx scripts/channel-browser-check.mjs` | A new local test business, real Express requests, PostgreSQL, one stock source, three switches, issue, resume, revoke and six receipts |
| apps/website | `node integrations.browser.cjs` | Isolated component with synthetic responses, keyboard selection, six transitions, failure and recovery, mobile layout, English and Bangla |
| apps/website | `npm test` | Client data contracts, errors, auth refresh and recovery after a lost response |
| pos | `npm test -- --maxWorkers=2` | POS suite including the review, cancellation, restricted mode controls and terminal confirmation |

The browser scripts substitute business selection and navigation. They do not use a merchant session. The backend integration suites exercise WooCommerce with a controlled receiver. Complete the [bilingual merchant pilot](INTEGRATIONS-PILOT.md) before claiming usability sign-off.

## Local verification record

13 December 2026. The final runs passed on the development workstation.

| Check | Result |
| --- | --- |
| Backend integration tests against disposable PostgreSQL | 166 passed across 17 suites |
| Website unit and component tests | 54 passed across 9 files |
| POS tests | 566 passed across 116 files, including nine business-operations tests |
| TypeScript | Backend, website and POS passed |
| Browser with test responses | All six transitions, error recovery, branch selection controls, dismissal, business isolation, English and Bangla rendering, keyboard activation and a 360 px layout passed |
| Browser with isolated API and database | Six successful receipts, one stock source, credential suspension, explicit resume and revocation passed |
| Local portal route | HTTP 200 at `/account/integrations` |

The configured development database received 0231 and 0232. Earlier unrelated migrations 0226–0229 were left pending. The test database had the full migration history. No live WooCommerce merchant site was connected, no production release was made and merchant comprehension results are pending.
