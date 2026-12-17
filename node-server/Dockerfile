# Multi-stage build for the Node (TypeScript) MCP backend.
# Stage 1 compiles TS -> dist/; stage 2 ships a slim runtime image.
# Build context is the repo root (see compose.yaml `app.build`).

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY node-server/package.json node-server/package-lock.json ./
RUN npm ci
COPY node-server/tsconfig.json ./
COPY node-server/src ./src
RUN npm run build

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
# Git sha reported by health_check.build (docker build --build-arg BUILD_SHA=$(git rev-parse --short HEAD)).
ARG BUILD_SHA=dev
ENV BUILD_SHA=$BUILD_SHA
WORKDIR /app
COPY node-server/package.json node-server/package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist

# The Analysis LM system prompts ship with the code and are read at analysis
# time; the services resolve them from /src/prompts (dist/../../src/prompts).
COPY src/prompts/ /src/prompts/

# Built-in OCR test samples (Integrations → OCR), read from /app/public/samples
# by admin/ocrTestSamples.ts. Small synthetic files (~250 KB total).
COPY public/samples/ ./public/samples/

# Reference data bundled with the code (CodeSystem supplements, abbreviation lexicon),
# applied by the worker on IG import; the app reads it for the IG page (bundled list and
# restore). Resolved as dist/../data (conceptSearch/bundled.ts bundledDataDir). ~2.6 MB.
COPY node-server/data/ ./data/

# Country-pack manifests (packs/<id>/pack.yaml), read at startup by packs/loader.ts
# (resolved as dist/../packs → /app/packs; override PACKS_DIR).
COPY packs/ ./packs/

# MCP transport port (overridden by MCP_PORT at runtime).
EXPOSE 8000
# Metrics port.
EXPOSE 9090

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.MCP_PORT||8000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server.js"]
