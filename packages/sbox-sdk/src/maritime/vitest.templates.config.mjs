import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    fileParallelism: false,
    include: ["src/maritime/templates.live.test.ts"],
    testTimeout: 15 * 60_000,
  },
});
