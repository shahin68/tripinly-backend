# syntax=docker/dockerfile:1

# Our own street routes (walk, bike, car): one image for two Railway
# services, "valhalla" (`node dist/scripts/valhalla-serve.js`, answers on the
# private network) and "valhalla-builder" (cron, `node
# dist/scripts/valhalla-build.js`, builds the street map and uploads it to R2).
# See docs/deploy/valhalla.md. Build context: the repository root.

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

FROM node:24-trixie-slim AS runtime
ENV NODE_ENV=production
# Valhalla's own release on PyPI, programs and libraries included, pinned by
# version and checksum. osmium merges extracts (builder).
ARG VALHALLA_VERSION=3.9.3
ARG VALHALLA_SHA256=3b9aea5b8035ca5a5cb3073f8ca36a85402ec6cc6b629e47f3f1e7bc5a4d7873
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates osmium-tool python3-venv \
  && rm -rf /var/lib/apt/lists/* \
  && python3 -m venv /opt/valhalla \
  && echo "pyvalhalla==${VALHALLA_VERSION} --hash=sha256:${VALHALLA_SHA256}" > /tmp/valhalla.txt \
  && /opt/valhalla/bin/pip install --no-cache-dir --no-deps --require-hashes -r /tmp/valhalla.txt
# Straight to the programs: the ones in /opt/valhalla/bin are Python around them,
# which would keep running when only they are stopped.
ENV PATH="/opt/valhalla/lib/python3.13/site-packages/valhalla/bin:/opt/valhalla/bin:${PATH}"
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# As root, because Railway's volumes belong to root; Valhalla itself runs as "node".
EXPOSE 8080
CMD ["node", "dist/scripts/valhalla-serve.js"]
