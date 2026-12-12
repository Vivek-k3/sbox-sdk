import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": import.meta.dirname },
  },
  test: {
    // Tests must never reach a real Redis, even if the shell has it configured.
    env: { UPSTASH_REDIS_REST_TOKEN: "", UPSTASH_REDIS_REST_URL: "" },
    environment: "node",
    include: ["lib/**/*.test.ts"],
  },
});
