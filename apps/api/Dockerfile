# Build from the repository root with -f apps/api/Dockerfile.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/web-pos/package.json apps/web-pos/
COPY apps/api/package.json apps/api/
COPY packages/contracts/package.json packages/contracts/
COPY packages/pos-core/package.json packages/pos-core/
COPY scripts/prepare-workspaces.mjs scripts/
COPY packages/ packages/
ENV PUPPETEER_SKIP_DOWNLOAD=true
RUN npm ci
COPY apps/api/ apps/api/
RUN npm run build -w apps/api

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PUPPETEER_SKIP_DOWNLOAD=true PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
RUN apk add --no-cache chromium font-noto-bengali
COPY package.json package-lock.json ./
COPY apps/web-pos/package.json apps/web-pos/
COPY apps/api/package.json apps/api/
COPY packages/contracts/package.json packages/contracts/
COPY packages/pos-core/package.json packages/pos-core/
COPY scripts/prepare-workspaces.mjs scripts/
RUN npm ci --omit=dev --workspace=apps/api
COPY --from=build /app/packages/contracts/dist packages/contracts/dist
WORKDIR /app/apps/api
COPY --from=build /app/apps/api/dist ./dist
COPY apps/api/scripts/migrate.mjs apps/api/scripts/storefront-preflight.mjs ./scripts/
COPY apps/api/drizzle ./drizzle
RUN mkdir -p /home/node/.ezpos/media && chown -R node:node /home/node/.ezpos
EXPOSE 3000
USER node
RUN node --input-type=module -e "import { saleInputV1 } from '@ezpos/contracts'; import 'sharp'; import '@node-rs/argon2'"
CMD ["node", "dist/src/server.js"]
