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

# su-exec drops root privileges for the app (see docker/entrypoint.sh)
RUN apk add --no-cache su-exec

# Copy built frontend and backend source
COPY --from=builder /app/dist ./dist
COPY src ./src
COPY shared ./shared

# The entrypoint runs the app as the unprivileged `node` user. Started as root
# (the default), it first hands /app/data and the SQLite files to that user, so
# volumes created by earlier root-running images keep working. If a user is set
# at run time (`docker run --user`, a Kubernetes securityContext) that is used
# as is, and the data volume must already be writable by it.
COPY docker/entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 755 /usr/local/bin/docker-entrypoint.sh

# SQLite database lives here; mount a volume to persist it.
VOLUME ["/app/data"]

EXPOSE 3002

ENV NODE_ENV=production \
    PORT=3002 \
    DB_PATH=/app/data/big10survivor.db

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD wget -qO- "http://127.0.0.1:${PORT:-3002}/api/health" > /dev/null || exit 1

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "src/index.js"]
