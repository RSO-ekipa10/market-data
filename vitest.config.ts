import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["node_modules/**"],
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
      // main.ts needs real infrastructure to run; ports.ts holds interfaces only, so there is nothing to measure.
      exclude: ["src/main.ts", "src/usecases/ports.ts"],
      thresholds: { statements: 80, functions: 80, lines: 80 },
    },
  },
});
