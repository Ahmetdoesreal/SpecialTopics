import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// services/api (uvicorn) in development; override with CAMPUS_TICKETS_API.
const API_TARGET = process.env.CAMPUS_TICKETS_API ?? "http://127.0.0.1:8000";
// WALLET-16: the wallet's own bitcoind REST interface for ticket proofs (no CORS
// headers, so proxied). By default the local network's campus node.
const NODE_TARGET = process.env.CAMPUS_TICKETS_NODE ?? "http://127.0.0.1:18504";
process.env.VITE_NODE_NAME ??= process.env.CAMPUS_TICKETS_NODE ? "cüzdan düğümü" : "campus";
// WALLET-20: a second node to ask the same question; by default the club node.
// With CAMPUS_TICKETS_NODE set and no CAMPUS_TICKETS_PEER_NODE there is none.
const PEER_TARGET =
  process.env.CAMPUS_TICKETS_PEER_NODE ?? (process.env.CAMPUS_TICKETS_NODE ? null : "http://127.0.0.1:18501");
if (!PEER_TARGET) process.env.VITE_PEER_REST ??= "off";
process.env.VITE_PEER_NAME ??= process.env.CAMPUS_TICKETS_PEER_NODE ? "ikinci düğüm" : "club";
const proxy = {
  "/api": { target: API_TARGET, changeOrigin: true, rewrite: (path) => path.replace(/^\/api/, "") },
  // A regex key: a plain "/node" prefix would also catch Vite's own /node_modules.
  "^/node/": { target: NODE_TARGET, changeOrigin: true, rewrite: (path) => path.replace(/^\/node/, "") },
  ...(PEER_TARGET && {
    "^/peer/": { target: PEER_TARGET, changeOrigin: true, rewrite: (path) => path.replace(/^\/peer/, "") },
  }),
};

// IndexedDB and crypto.getRandomValues need a secure context in production:
// localhost/127.0.0.1 in development, HTTPS when served to phones.
export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5175, strictPort: true, proxy },
  preview: { host: "127.0.0.1", port: 4175, strictPort: true, proxy },
});
