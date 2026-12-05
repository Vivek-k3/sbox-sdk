import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Paid live checks run through their own configs (see `test:live`).
    exclude: [
      "src/live/**",
      "src/maritime/templates.live.test.ts",
      "node_modules/**",
    ],
    setupFiles: ["./src/internal/test-setup.ts"],
    typecheck: {
      enabled: true,
      include: ["src/**/*.test-d.ts"],
      tsconfig: "./tsconfig.typetest.json",
    },
  },
});
