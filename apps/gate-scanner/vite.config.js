import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const API_TARGET = process.env.CAMPUS_TICKETS_API ?? "http://127.0.0.1:8000";

// Camera access needs a secure context: localhost/127.0.0.1 in development,
// HTTPS when served to phones at the gate. /api is proxied to services/api.
// GATE-15: the gate's own bitcoind REST interface (no CORS headers, so proxied).
// By default the local network's gate-north node; CAMPUS_TICKETS_NODE points it
// elsewhere and VITE_NODE_NAME names it on screen.
const NODE_TARGET = process.env.CAMPUS_TICKETS_NODE ?? "http://127.0.0.1:18502";
process.env.VITE_NODE_NAME ??= process.env.CAMPUS_TICKETS_NODE ? "kapı düğümü" : "gate-north";
// GATE-17: a second node every ticket is also checked on, by default gate-south.
// With CAMPUS_TICKETS_NODE set and no CAMPUS_TICKETS_PEER_NODE there is none.
const PEER_TARGET = process.env.CAMPUS_TICKETS_PEER_NODE ?? (process.env.CAMPUS_TICKETS_NODE ? null : "http://127.0.0.1:18503");
if (!PEER_TARGET) process.env.VITE_PEER_REST ??= "off";
process.env.VITE_PEER_NAME ??= process.env.CAMPUS_TICKETS_PEER_NODE ? "ikinci düğüm" : "gate-south";
const proxy = {
  "/api": { target: API_TARGET, changeOrigin: true, rewrite: (path) => path.replace(/^\/api/, "") },
  // A regex key: a plain "/node" prefix would also catch Vite's own /node_modules.
  "^/node/": { target: NODE_TARGET, changeOrigin: true, rewrite: (path) => path.replace(/^\/node/, "") },
  ...(PEER_TARGET && {
    "^/peer/": { target: PEER_TARGET, changeOrigin: true, rewrite: (path) => path.replace(/^\/peer/, "") },
  }),
};

export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5174, strictPort: true, proxy },
  preview: { host: "127.0.0.1", port: 4174, strictPort: true, proxy },
});
