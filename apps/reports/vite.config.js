import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// services/api on its default port; the screen calls it as /api (same origin, no CORS).
// VITE_CAMPUS_TICKETS_API=sample shows the built-in sample report instead (MODEL-09).
const API_TARGET = process.env.CAMPUS_TICKETS_API_URL ?? "http://127.0.0.1:8000";
const apiProxy = {
  "/api": { target: API_TARGET, changeOrigin: true, rewrite: (path) => path.replace(/^\/api/, "") },
};

export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5176, strictPort: true, proxy: apiProxy },
  preview: { host: "127.0.0.1", port: 4176, strictPort: true, proxy: apiProxy },
});
