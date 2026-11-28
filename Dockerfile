# Debian slim rather than Alpine: better-sqlite3's own runtime loader picks
# prebuilds/linux-{arch}.node for glibc and linuxmusl-{arch}.node for musl, so
# either works — but glibc is the better-tested path for Node's own binaries.
#
# `--ignore-scripts` is load-bearing, not a micro-optimisation. better-sqlite3
# ships prebuilt binaries for linux/darwin/win32 on x64 and arm64 inside its
# npm package, so nothing here needs compiling. npm nevertheless runs
# `node-gyp rebuild` on it automatically, because of its implicit rule that a
# package with a binding.gyp and no install script must be built — which fails
# outright in a slim image with no Python or compiler. Skipping install scripts
# avoids a build we never wanted; lib/binding.js then resolves the shipped
# prebuild at require time. The alternative, installing python3/make/g++, would
# add a toolchain to every build to produce a binary we already have.

# ---- full dependencies, for building ----
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

# ---- production dependencies only ----
FROM node:22-bookworm-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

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

# The SQLite file lives here, backed by a volume.
RUN mkdir -p /app/var && chown -R node:node /app/var

# Privileges are dropped by the entrypoint rather than with `USER node` here.
# A volume mounted at /app/var arrives owned by root and shadows the chown
# above, so the directory has to be fixed at start-up — before dropping to the
# unprivileged user that the app actually runs as.
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]

EXPOSE 3000

# Readiness, not liveness: compose should not consider this healthy until it
# can actually answer a caller.
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server/index.js"]
