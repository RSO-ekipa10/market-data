# Node.js base, pinned by tag and digest; the major version follows "engines" in package.json.
FROM node:24.22.2-trixie-slim@sha256:0820eaa85e07d0490446dd01d14707e17e6108a36988cf374899cd057eb3812d AS base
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
COPY --from=prod-deps /app/node_modules ./node_modules
# The service, and the commands an operator runs beside it (dist/replay.js, backfill.js and parked.js).
COPY --from=build /app/dist ./dist
# The service runs these when it starts.
COPY migrations ./migrations
# The GraphQL schema is read at start.
COPY contracts/graphql ./contracts/graphql
# The chart also runs the container as a non-root user with a read-only root file system; "node" is the image's own.
USER node
# The API and the health probes share this port.
EXPOSE 8080
CMD ["node", "dist/main.js"]
