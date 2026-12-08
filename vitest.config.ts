import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // Files share one MySQL instance and truncate the same tables: run serially.
    fileParallelism: false,
  },
});
