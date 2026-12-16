# Build from the repository root with -f ezPosBackend/Dockerfile.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY pos/package.json pos/
COPY ezPosBackend/package.json ezPosBackend/
COPY packages/contracts/package.json packages/contracts/
COPY packages/pos-core/package.json packages/pos-core/
COPY scripts/prepare-workspaces.mjs scripts/
COPY packages/ packages/
ENV PUPPETEER_SKIP_DOWNLOAD=true
RUN npm ci
COPY ezPosBackend/ ezPosBackend/
RUN npm run build -w ezPosBackend

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PUPPETEER_SKIP_DOWNLOAD=true PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
RUN apk add --no-cache chromium font-noto-bengali
COPY package.json package-lock.json ./
COPY pos/package.json pos/
COPY ezPosBackend/package.json ezPosBackend/
COPY packages/contracts/package.json packages/contracts/
COPY packages/pos-core/package.json packages/pos-core/
COPY scripts/prepare-workspaces.mjs scripts/
RUN npm ci --omit=dev --workspace=ezPosBackend
COPY --from=build /app/packages/contracts/dist packages/contracts/dist
WORKDIR /app/ezPosBackend
COPY --from=build /app/ezPosBackend/dist ./dist
COPY ezPosBackend/scripts/migrate.mjs ezPosBackend/scripts/storefront-preflight.mjs ./scripts/
COPY ezPosBackend/drizzle ./drizzle
RUN mkdir -p /home/node/.ezpos/media && chown -R node:node /home/node/.ezpos
EXPOSE 3000
USER node
RUN node --input-type=module -e "import { saleInputV1 } from '@ezpos/contracts'; import 'sharp'; import '@node-rs/argon2'"
CMD ["node", "dist/src/server.js"]
