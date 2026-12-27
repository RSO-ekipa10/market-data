# Node.js base, pinned by tag and digest; the major version follows "engines" in package.json.
FROM node:24.24.0-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS base
WORKDIR /app
COPY package.json package-lock.json ./

# Production dependencies only: this is what the final image ships.
FROM base AS prod-deps
RUN npm ci --omit=dev --ignore-scripts

# Full dependencies plus the sources, to compile TypeScript into dist/.
FROM base AS build
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# Final image: no compiler, no dev dependencies, no npm cache.
FROM base AS runtime
ENV NODE_ENV=production
# The service runs on node alone: npm, npx, corepack and yarn stay out of the image that runs.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
  /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
COPY --from=prod-deps /app/node_modules ./node_modules
# The service, and the commands an operator runs beside it (dist/replay.js, backfill.js and parked.js).
COPY --from=build /app/dist ./dist
# The service runs these when it starts.
COPY migrations ./migrations
# The GraphQL schema is read at start.
COPY contracts/graphql ./contracts/graphql
# The commit this image is built from, for the traces; the service calls an empty one "unknown". Down here, since every
# layer below an ARG is built again when its value changes.
ARG VERSION=""
ENV SERVICE_VERSION=$VERSION
# The chart also runs the container as a non-root user with a read-only root file system; "node" is the image's own.
USER node
# The API and the health probes share this port.
EXPOSE 8080
CMD ["node", "dist/main.js"]
