import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const API_TARGET = process.env.CAMPUS_TICKETS_API ?? "http://127.0.0.1:8000";

// Camera access needs a secure context: localhost/127.0.0.1 in development,
// HTTPS when served to phones at the gate. /api is proxied to services/api.
const proxy = {
  "/api": { target: API_TARGET, changeOrigin: true, rewrite: (path) => path.replace(/^\/api/, "") },
};

export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5174, strictPort: true, proxy },
  preview: { host: "127.0.0.1", port: 4174, strictPort: true, proxy },
});
