import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Camera access needs a secure context: localhost/127.0.0.1 in development,
// HTTPS when served to phones at the gate.
export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5174, strictPort: true },
  preview: { host: "127.0.0.1", port: 4174, strictPort: true },
});
