# Debian slim rather than Alpine on purpose: better-sqlite3 ships prebuilt
# binaries for glibc, so the image builds without a compiler toolchain. (If a
# future dep does need to compile, add python3/make/g++ to the build stage only
# — never to the runtime stage.)

# ---- full dependencies, for building ----
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# ---- production dependencies only ----
FROM node:22-bookworm-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ---- build client + server ----
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

# ---- runtime ----
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000

COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY data ./data

# The SQLite file lives here, backed by a named volume. It must be writable by
# the unprivileged user the process actually runs as.
RUN mkdir -p /app/var && chown -R node:node /app/var

USER node
EXPOSE 3000

# Readiness, not liveness: compose should not consider this healthy until it
# can actually answer a caller.
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server/index.js"]
