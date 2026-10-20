import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "contracts/tests/**/*.test.{js,mjs}",
      "tests/**/*.test.{js,mjs,jsx,ts,tsx}",
    ],
    passWithNoTests: false,
  },
});
