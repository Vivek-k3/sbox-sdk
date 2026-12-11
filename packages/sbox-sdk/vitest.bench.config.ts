import { defineConfig } from "vitest/config";

/**
 * CI-safe smoke for bench/ — kept out of `vitest.config.ts` (which only globs
 * `src/**`) so the normal `pnpm test` stays fast. Run: `pnpm bench:smoke`.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["bench/**/*.test.ts"],
  },
});
