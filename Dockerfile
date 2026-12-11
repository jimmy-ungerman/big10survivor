# ── Stage 1: build the React frontend ──────────────────────────────────────
FROM node:26-alpine AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build


# ── Stage 2: production image ───────────────────────────────────────────────
FROM node:26-alpine AS production

WORKDIR /app

# Install only production dependencies
COPY package*.json ./
RUN npm ci --omit=dev

# Copy built frontend and backend source
COPY --from=builder /app/dist ./dist
COPY src ./src
COPY shared ./shared

# SQLite database lives here; mount a volume to persist it. The directory is created and
# owned by uid 1000 before VOLUME, so a fresh volume starts out writable by the app user.
# A volume that already exists keeps its own ownership and must be writable by uid 1000
# (in Kubernetes the pod's fsGroup does that).
RUN mkdir -p /app/data && chown 1000:1000 /app/data
VOLUME ["/app/data"]

# Run as the `node` user (uid/gid 1000) in every environment, not only where the platform
# sets a user. Numeric, so Kubernetes can verify runAsNonRoot without a securityContext.
USER 1000:1000

EXPOSE 3002 9090

ENV NODE_ENV=production \
    PORT=3002 \
    DB_PATH=/app/data/big10survivor.db

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD wget -qO- "http://127.0.0.1:${PORT:-3002}/api/health" > /dev/null || exit 1

CMD ["node", "src/index.js"]
