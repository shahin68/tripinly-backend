# syntax=docker/dockerfile:1

# Our own openrouteservice (walk, bike and car routes): one image for two
# Railway services, "ors" (`node dist/scripts/ors-serve.js`, answers on the
# private network) and "ors-builder" (cron, `node dist/scripts/ors-build.js`,
# builds each country's map and uploads it to R2).
# See docs/deploy/own-ors.md. Build context: the repository root.

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json nest-cli.json prisma.config.ts ./
COPY prisma ./prisma
COPY src ./src
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build npx prisma generate \
  && npm run build \
  && npm prune --omit=dev

# v10.2.0. A new version reads only its own maps: change MAP_VERSION in
# src/modules/routing/own-ors/own-ors-map.ts with it, and run ors-builder first.
FROM openrouteservice/openrouteservice@sha256:4e85c9278fd87d9bcf93a249ba69f551dfa76199f218dea7e6e34ef7a96c4ae1 AS ors

FROM eclipse-temurin:25-jre-noble@sha256:e1f573688f5faf6da5726c0edc3a52bfd8b160f512532ba3aa5a37a79d5c9ffb AS java

FROM node:24-trixie-slim AS runtime
ENV NODE_ENV=production
# osmium cuts the country out of the continent, shapely widens its border (builder).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates osmium-tool python3-shapely \
  && rm -rf /var/lib/apt/lists/*
COPY --from=java /opt/java/openjdk /opt/java
COPY --from=ors /ors.jar /opt/ors/ors.jar
COPY docker/ors/*.py /opt/ors/
ENV PATH="/opt/java/bin:${PATH}"
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# Starts as root, because Railway's volumes belong to root, and goes on as "node" (becomeNode).
EXPOSE 8080
CMD ["node", "dist/scripts/ors-serve.js"]
