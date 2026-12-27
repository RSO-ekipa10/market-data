import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

// Dependency rule (ADR-001): imports point inward. The domain knows no other layer and no framework or driver, use
// cases know the domain and their ports, adapters never reach into the web layer.
const FRAMEWORK_PACKAGES = ["fastify", "pg", "pg/*", "jose", "pino", "prom-client", "@nats-io/*", "@opentelemetry/api"];

/** Globs that match a layer folder from anywhere, plus the relative forms for imports of `../layer`. */
const layerGlobs = (...layers) => layers.flatMap((layer) => [`**/${layer}/**`, `../${layer}`, `../../${layer}`]);

/** An `no-restricted-imports` entry that forbids the framework packages and the given import patterns. */
const importBoundary = ({ frameworkMessage, groups, groupMessage, extraPatterns = [] }) => ({
  "no-restricted-imports": [
    "error",
    {
      paths: FRAMEWORK_PACKAGES.map((name) => ({ name, message: frameworkMessage })),
      patterns: [{ group: groups, message: groupMessage }, ...extraPatterns],
    },
  ],
});

const entryPoints = ["**/config.js", "**/main.js"];

export default defineConfig(
  { ignores: ["coverage/", "dist/", "helm/", "node_modules/", "reports/"] },
  {
    files: ["**/*.js"],
    extends: [js.configs.recommended],
  },
  {
    files: ["**/*.ts"],
    extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { ignoreRestSiblings: true, argsIgnorePattern: "^_" }],
    },
  },
  {
    files: ["src/domain/**/*.ts"],
    rules: importBoundary({
      frameworkMessage: "The domain is pure: no framework or driver.",
      groups: [...layerGlobs("usecases", "adapters", "web"), ...entryPoints],
      groupMessage: "The domain imports nothing from outer layers.",
      // Sub-paths and scoped packages are only caught by a pattern, not by an exact name.
      extraPatterns: [{ group: ["@nats-io/*", "@opentelemetry/*", "pg/*"], message: "The domain is pure: no framework or driver." }],
    }),
  },
  {
    files: ["src/usecases/**/*.ts"],
    rules: importBoundary({
      frameworkMessage: "Use cases depend on ports, not on frameworks.",
      groups: [...layerGlobs("adapters", "web"), ...entryPoints],
      groupMessage: "Use cases import only the domain and their ports.",
    }),
  },
  {
    files: ["src/adapters/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ group: ["**/web/**", "../web", "../../web", "**/main.js"], message: "Adapters do not import the web layer." }] },
      ],
    },
  },
  {
    files: ["tests/**/*.ts"],
    rules: Object.fromEntries(
      // Bodies parsed from JSON are untyped in tests on purpose.
      ["no-explicit-any", "no-unsafe-argument", "no-unsafe-assignment", "no-unsafe-call", "no-unsafe-member-access", "no-unsafe-return"].map(
        (rule) => [`@typescript-eslint/${rule}`, "off"],
      ),
    ),
  },
);
