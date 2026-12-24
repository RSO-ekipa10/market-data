import { defineConfig } from "vitest/config";

// Against a real PostgreSQL and a real NATS server that Testcontainers starts, so a Docker daemon has to be running. One file at a time.
export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 30_000,
    // The first start of a container may include pulling its image.
    hookTimeout: 240_000,
  },
});
