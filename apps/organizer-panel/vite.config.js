import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// services/api on its default port; the panel calls it as /api (same origin, no CORS).
const API_TARGET = process.env.CAMPUS_TICKETS_API_URL ?? "http://127.0.0.1:8000";
// PANEL-16: the club node's REST interface (bitcoind -rest sends no CORS headers),
// the local network's club node by default (services/chain localnet).
const NODE_TARGET = process.env.CAMPUS_TICKETS_NODE ?? "http://127.0.0.1:18501";
const apiProxy = {
  "/api": { target: API_TARGET, changeOrigin: true, rewrite: (path) => path.replace(/^\/api/, "") },
  // A regex key: a plain "/node" prefix would also catch Vite's own /node_modules.
  "^/node/": { target: NODE_TARGET, changeOrigin: true, rewrite: (path) => path.replace(/^\/node/, "") },
};

export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5173, strictPort: true, proxy: apiProxy },
  preview: { host: "127.0.0.1", port: 4173, strictPort: true, proxy: apiProxy },
});
