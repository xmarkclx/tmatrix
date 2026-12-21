import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.{ts,js}"],
    setupFiles: ["test/setup/runtime-secrets.ts"],
    coverage: {
      reporter: ["text", "json-summary"]
    },
    restoreMocks: true,
    testTimeout: 10_000
  }
});
