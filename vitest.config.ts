import { defineConfig } from "vitest/config";

export default defineConfig({
  // graphql ships two builds, and graphql refuses a mix of them. mercurius and Node take the CommonJS one; without this
  // line Vite takes the other for the source files.
  resolve: { alias: [{ find: /^graphql$/, replacement: "graphql/index.js" }] },
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["node_modules/**", "tests/integration/**"],
    // Single worker, files one after another: keeps a development laptop responsive.
    maxWorkers: 1,
    fileParallelism: false,
    reporters: ["default", "junit"],
    outputFile: { junit: "reports/junit.xml" },
    coverage: {
      provider: "v8",
      reportsDirectory: "coverage",
      reporter: ["text", "lcov", "json-summary"],
      include: ["src/**/*.ts"],
      // main.ts and the commands' entry files, the PostgreSQL adapter and the JetStream consumer need real infrastructure to run (npm run
      // test:integration covers the two adapters; what the consumer does with a message is in message-handlers.ts);
      // the ports hold interfaces only, so there is nothing to measure. command-store.ts only connects the commands to
      // the database.
      exclude: ["src/main.ts", "src/replay.ts", "src/backfill.ts", "src/parked.ts", "src/command-store.ts", "src/usecases/ports/**", "src/adapters/postgres/**", "src/adapters/nats/jetstream-consumer.ts"],
      thresholds: { statements: 80, functions: 80, lines: 80 },
    },
  },
});
