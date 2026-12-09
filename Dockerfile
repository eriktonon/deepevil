# ============================================================================
# DeepEvil v2.0.0 — Hardened Zero-ABI Multi-Stage Dockerfile (AD-6, AD-7, AD-8)
# ============================================================================
# Stage 1: Deterministic production dependency install (zero native C++ addons)
# Note: Node 22.23.5 LTS (pinned by manifest digest) includes node:sqlite WITH FTS5 compiled in
# (older 22.14 builds lacked SQLITE_ENABLE_FTS5).
FROM node:22.23.5-alpine3.23@sha256:6868d4695b947ee120bffaa463fecd68cde370d7bfec92955e7c8ac576b4f475 AS deps

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
 && npm cache clean --force

# Stage 2: Minimal non-root runtime image (read-only code tree + writable volumes)
FROM node:22.23.5-alpine3.23@sha256:6868d4695b947ee120bffaa463fecd68cde370d7bfec92955e7c8ac576b4f475 AS runtime

LABEL org.opencontainers.image.title="DeepEvil v2.0.0" \
      org.opencontainers.image.description="DeepEvil v2.0.0 — Sovereign AI Research Engine (Zero-ABI node:sqlite + FTS5)" \
      org.opencontainers.image.version="2.0.0" \
      org.opencontainers.image.authors="Erik Tonon" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.source="https://github.com/preceptor-os/deepevil"

WORKDIR /app

# Create isolated user-owned data/config volumes while keeping /app owned by root (read-only to node)
RUN mkdir -p /data /config /app/public/vendor \
 && chown -R node:node /data /config \
 && chmod 0700 /data /config

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./package.json
COPY bin ./bin
COPY catalog ./catalog
COPY src ./src
COPY public/i18n.js ./public/i18n.js
COPY public/app.js ./public/app.js
COPY public/desktop-bridge.js ./public/desktop-bridge.js
COPY public/styles.css ./public/styles.css
COPY public/favicon.svg ./public/favicon.svg
COPY public/vendor ./public/vendor
COPY .env.example ./.env.example

RUN chmod 0755 /app/bin/deepevil-server.js

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DEEPEVIL_DATA_DIR=/data \
    DEEPEVIL_CONFIG_DIR=/config \
    DEEPEVIL_CACHE_DIR=/tmp/deepevil-cache \
    DEEPEVIL_NO_DOTENV=1 \
    QDRANT_ENABLED=false \
    SEARCH_PROVIDER=keyless \
    LLM_PROVIDER=llama-server \
    LLAMA_MODEL=eriktonon/deepseek-v4.1-flash-1017:9b

VOLUME ["/data", "/config"]

EXPOSE 3000

USER node

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -q --spider http://127.0.0.1:3000/health || exit 1

CMD ["node", "bin/deepevil-server.js", "start"]
