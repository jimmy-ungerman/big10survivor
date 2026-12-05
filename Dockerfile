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

# SQLite database lives here; mount a volume to persist it.
#
# The image still runs as root, as it always has: volumes created by earlier
# images are root-owned, and a non-root default would leave them unwritable on
# upgrade. To run unprivileged, set the user at run time (`docker run --user`,
# or a Kubernetes securityContext) and make the data volume writable by it.
VOLUME ["/app/data"]

EXPOSE 3002

ENV NODE_ENV=production \
    PORT=3002 \
    DB_PATH=/app/data/big10survivor.db

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD wget -qO- "http://127.0.0.1:${PORT:-3002}/api/health" > /dev/null || exit 1

CMD ["node", "src/index.js"]
