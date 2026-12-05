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

# SQLite database lives here; mount a volume to persist it. Created and owned
# by the unprivileged user so a fresh volume is writable without running as root.
# (An orchestrator that sets its own user, such as a Kubernetes securityContext,
# overrides USER below; the volume just needs to be writable by that user.)
RUN mkdir -p /app/data && chown node:node /app/data
VOLUME ["/app/data"]

EXPOSE 3002

ENV NODE_ENV=production \
    PORT=3002 \
    DB_PATH=/app/data/big10survivor.db

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" > /dev/null || exit 1

CMD ["node", "src/index.js"]
