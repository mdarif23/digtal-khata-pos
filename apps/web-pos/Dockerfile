# Build from the repository root with -f apps/web-pos/Dockerfile.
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
COPY apps/web-pos/ apps/web-pos/
ARG VITE_API_URL=/api
ARG VITE_WEBSITE_URL=/
ENV VITE_API_URL=$VITE_API_URL VITE_WEBSITE_URL=$VITE_WEBSITE_URL
RUN npm run build -w apps/web-pos

FROM nginx:1.27-alpine
COPY --from=build /app/apps/web-pos/dist /usr/share/nginx/html
COPY apps/web-pos/nginx-spa.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
