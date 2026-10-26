import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Sample data only until API-14 serves /reports/*.
export default defineConfig({
  plugins: [react()],
  server: { host: "127.0.0.1", port: 5176, strictPort: true },
  preview: { host: "127.0.0.1", port: 4176, strictPort: true },
});
