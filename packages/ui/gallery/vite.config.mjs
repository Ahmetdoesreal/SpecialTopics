// The component gallery (MODEL-13): every packages/ui component in every state on
// one page, for the visual regression tests in tests/model/visual.
//
//   npm run gallery -w @campus-tickets/ui
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: new URL(".", import.meta.url).pathname,
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5179, strictPort: true },
});
