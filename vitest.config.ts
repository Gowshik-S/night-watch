import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Tests run against workspace sources, so nothing has to be built first.
    alias: {
      "@night-watch/shared": fileURLToPath(new URL("./shared/src/index.ts", import.meta.url)),
    },
  },
  test: {
    include: ["*/src/**/*.test.ts"],
    // Keyless and offline: never let a shell's live-model variables reach the tests.
    setupFiles: ["./vitest.setup.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      reportsDirectory: "coverage",
      include: ["*/src/**/*.ts"],
      exclude: ["**/*.test.ts", "**/src/testing/**"],
    },
  },
});
