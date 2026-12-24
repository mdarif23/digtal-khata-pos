# ezPos website

The public SaaS website for **ezPos** — a web-based point of sale for small
and medium retailers. Built with Next.js (App Router), TypeScript, and
Tailwind CSS.

This app serves the marketing site, customer portal at `/account` and SaaS administration at `/saas-admin`. The [web POS](../web-pos/) runs separately.

## Getting started

Run these commands from the repository root. The website has its own dependency lock.

```bash
cd apps/website
npm ci
npm run dev
```

The development server runs at <http://localhost:3001>. The API uses port 3000 by default.

## Scripts

| Command           | Description                    |
| ----------------- | ------------------------------ |
| `npm run dev`     | Start the dev server (port 3001) |
| `npm run build`   | Production build               |
| `npm run start`   | Serve the production build     |
| `npm run lint`    | Run ESLint                     |

## Environment variables

Place local settings in `apps/website/.env.local`. Keep credentials out of public variables. Set the `NEXT_PUBLIC_` variables before building.

| Variable                 | Purpose                                                        |
| ------------------------ | -------------------------------------------------------------- |
| `NEXT_PUBLIC_SITE_URL`   | Public URL of this website (SEO metadata, Open Graph).         |
| `NEXT_PUBLIC_API_BASE_URL` | Browser API origin, normally `http://localhost:3000` in development. |
| `NEXT_PUBLIC_POS_URL` | Web POS origin, normally `http://localhost:5173` in development. |
| `API_BASE_URL`           | Base URL of the ezPos backend. Server-side only — never expose it with a `NEXT_PUBLIC_` prefix. |

## Structure

```text
src/
├── app/                  # App Router pages (home, features, pricing, faq, sign-in, sign-up)
├── components/
│   ├── forms/            # Forms and client-side validation
│   ├── layout/           # Site header and footer
│   ├── marketing/        # Hero, feature cards, FAQ items, decorative visuals
│   ├── pricing/          # Pricing plans client component
│   └── ui/               # Buttons, alerts, container
├── lib/
│   ├── api/              # Browser API clients and server-side fetchers
│   ├── format.ts         # Price/limit formatting helpers
│   ├── validations/      # Zod schemas (forms + API response validation)
│   └── utils.ts          # cn() class helper
```

## Pricing data

The pricing page and homepage teaser fetch active plans from the backend
endpoint `GET /api/subscription-plans` via `src/lib/api/subscription-plans.ts`,
which deduplicates requests during a server render. When the
backend is unreachable or returns malformed data, the pages show a clear
"temporarily unavailable" message instead of falling back to sample prices.
