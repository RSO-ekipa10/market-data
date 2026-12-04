# Two stages: the build stage compiles TypeScript, the runtime stage holds the production dependencies and the compiled
# code. The base image is pinned by tag and digest; its Node.js major matches "engines" in package.json.

# --- build stage -------------------------------------------------------------------------------------------
FROM node:24.22.2-trixie-slim@sha256:0820eaa85e07d0490446dd01d14707e17e6108a36988cf374899cd057eb3812d AS build
WORKDIR /app

# Dependencies first, so this layer stays cached while only the source changes.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# --- runtime stage -----------------------------------------------------------------------------------------
FROM node:24.22.2-trixie-slim@sha256:0820eaa85e07d0490446dd01d14707e17e6108a36988cf374899cd057eb3812d AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY --from=build /app/dist ./dist

# The base image's unprivileged user; the chart also enforces a non-root user and a read-only file system.
USER node
# 8080: the API and the health probes.
EXPOSE 8080
CMD ["node", "dist/main.js"]
