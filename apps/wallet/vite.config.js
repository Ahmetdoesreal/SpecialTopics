import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// IndexedDB and crypto.getRandomValues need a secure context in production:
// localhost/127.0.0.1 in development, HTTPS when served to phones.
export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5175, strictPort: true },
  preview: { host: "127.0.0.1", port: 4175, strictPort: true },
});
