import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// services/api (uvicorn) in development; override with CAMPUS_TICKETS_API.
const API_TARGET = process.env.CAMPUS_TICKETS_API ?? "http://127.0.0.1:8000";
const proxy = {
  "/api": { target: API_TARGET, changeOrigin: true, rewrite: (path) => path.replace(/^\/api/, "") },
};

// IndexedDB and crypto.getRandomValues need a secure context in production:
// localhost/127.0.0.1 in development, HTTPS when served to phones.
export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5175, strictPort: true, proxy },
  preview: { host: "127.0.0.1", port: 4175, strictPort: true, proxy },
});
