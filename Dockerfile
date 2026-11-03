# Pin the official Node image; update the digest through a reviewed dependency change.
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:4b150b48b4116e2a22f2c39cc27025fbf4f153e2078fd3b14d159fdb5c7279da
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY backend/tsconfig.json backend/tsconfig.build.json ./
COPY backend/apps/api/src ./apps/api/src
COPY backend/packages ./packages
RUN npm run build

# Reuse the lockfile install and remove build-only dependencies without another download.
FROM build AS production-dependencies
RUN npm prune --omit=dev --ignore-scripts --no-audit --no-fund --offline

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY backend/package.json ./package.json
COPY backend/scripts/healthcheck.mjs ./scripts/healthcheck.mjs
USER node
EXPOSE 3001
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --retries=3 CMD ["node", "scripts/healthcheck.mjs"]
CMD ["node", "dist/apps/api/src/server.js"]
