import { defineConfig } from "vitest/config";

export default defineConfig({
  // React 19 automatic JSX runtime for .jsx sources and tests.
  esbuild: { jsx: "automatic" },
  test: {
    include: [
      "contracts/tests/**/*.test.{js,mjs}",
      "tests/**/*.test.{js,mjs,jsx,ts,tsx}",
    ],
    passWithNoTests: false,
  },
});
