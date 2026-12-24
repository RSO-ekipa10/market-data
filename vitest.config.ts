import { defineConfig } from "vitest/config";

export default defineConfig({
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
      // main.ts and the PostgreSQL adapter need real infrastructure to run (npm run test:integration covers the
      // adapter); the ports hold interfaces only, so there is nothing to measure.
      exclude: ["src/main.ts", "src/usecases/ports/**", "src/adapters/postgres/**"],
      thresholds: { statements: 80, functions: 80, lines: 80 },
    },
  },
});
