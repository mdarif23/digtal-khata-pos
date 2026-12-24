# ezPos — Commercial SaaS POS Platform

ezPos is a web-based point of sale for small and medium retailers, packaged
as a commercial SaaS: a public marketing website with subscription signup,
a customer billing portal, and a platform-owner admin panel.

## Repository layout

Start with the [documentation index](docs/index.md) and [repository map](docs/architecture/repository-map.md).
The [commercial architecture implementation plan](docs/architecture/implementation-plan.md)
describes the A01–A10 migration and its [validation guide](docs/architecture/validation.md).
The table below lists the current paths.

| Path | App | Stack | Dev port |
|---|---|---|---|
| `apps/api/` | API (auth, tenancy, subscriptions, payments, jobs) | Express 5, TypeScript, PostgreSQL, Drizzle ORM | 3000 |
| `apps/web-pos/` | POS application (customer product) | React 19, Vite, react-router v7, Tailwind v4 | 5173 |
| `apps/website/` | Marketing site + customer portal (`/account`) + admin panel (`/saas-admin`) | Next.js 16 App Router | 3001 |
| `apps/storefront/` | Hosted storefront | Next.js | 3002 |
| `apps/hardware-bridge/` | Hardware bridge | Node.js | — |
| [`apps/desktop/`](docs/multi-terminal/phase-09-windows-pilot.md) | Windows cash register pilot with [stock and purchasing](docs/multi-terminal/phase-11-3-inventory-and-procurement.md) and [reports and orders](docs/multi-terminal/phase-11-4-reporting-and-commerce.md), separate installer and lockfile | Electron, packaged React POS, SQLite | — |
| [`apps/mobile/`](docs/multi-terminal/phase-10-4-android-counter.md) | Android owner, inventory, checkout, [offline cash](docs/multi-terminal/phase-10-3-android-offline.md), Windows handoff, [register operations](docs/multi-terminal/phase-11-1-register-operations.md), [payments and reversals](docs/multi-terminal/phase-11-2-payments-and-reversals.md), [stock and purchasing](docs/multi-terminal/phase-11-3-inventory-and-procurement.md) and [reports and orders](docs/multi-terminal/phase-11-4-reporting-and-commerce.md), separate lockfile | Expo, React Native, SQLite | — |
| `packages/contracts/` | Versioned checkout request, response and error schemas | TypeScript, Zod | — |
| `packages/pos-core/` | Cart pricing and unit conversions | TypeScript | — |

The [infrastructure sources](docs/architecture/repository-map.md) include the [Windows shop server](infrastructure/local-server/README.md), [Caddy](infrastructure/caddy/Caddyfile), [MinIO](infrastructure/minio/Dockerfile) and [rollback Nginx](infrastructure/nginx/ezpos.conf). Both Compose files stay at the repository root.

## Development

```bash
# From the repository root with Node 22 and PostgreSQL 16+.
# Configure the apps using their .env.example files.
npm ci                             # API, POS and both shared packages
npm ci --prefix apps/website
npm ci --prefix apps/storefront
npm run db:migrate -w apps/api  # use a development database
npm run dev                        # API, POS, website and storefront
```

Keep that terminal open and visit http://localhost:5173. The launcher runs
all four services with `concurrently`. Starting it again in the same checkout
reports the existing session. Use Ctrl+C in the original terminal or run
`npm run dev:stop` from a second terminal. Use `npm run dev:status` to check
port usage and `npm run dev:restart` to restart in the current terminal.
These commands only stop services launched together by this checkout.
If a port is occupied by a different process, stop it in its own terminal.

When upgrading an existing checkout, stop its development servers before moving files. Keep local settings private and configure them in each new app directory. Run the clean installs above to refresh workspace links. The [A09 move record](docs/architecture/a09.md) lists the unchanged installed paths.

The workspaces use one root lockfile. Run `npm run build` at the root to build
the packages, API and POS in order. Run `npm run build:shared` after editing
shared code during development. The existing per-app scripts still work.
The bridge has its own install with `npm ci --prefix apps/hardware-bridge`.
See the [Phase 03 guide](docs/multi-terminal/phase-03-workspaces.md) for
import rules, Docker build commands and verification.

A new signup gets a 14-day trial automatically; verification and password
emails print to the backend console until `EMAIL_PROVIDER` is configured.

## Tests

```bash
npm run test:shared
npm run typecheck -w pos
npm test -w pos
cd apps/api
npx tsc --noEmit                 # typecheck
npm test                         # unit tests only
INTEGRATION_TESTS=1 DATABASE_URL=postgres://.../ezpos_test npm test
# integration suites fail closed: they only run against a database named
# `ezpos_test`, which must be migrated first
```

CI (`.github/workflows/ci.yml`) runs backend tsc + migrations + the full
suite, shared checks, workspace image builds and independent app checks on every PR.

## Production

See `docs/DEPLOYMENT.md` (Docker Compose, domains, TLS, backups) and
`docs/SECURITY.md` (threat model and security decisions).
