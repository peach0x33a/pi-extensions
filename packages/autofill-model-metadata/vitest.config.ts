import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    coverage: {
      include: ["*.ts"],
      exclude: ["vitest.config.ts", "types.ts", "types-ext.ts"],
    },
  },
});
