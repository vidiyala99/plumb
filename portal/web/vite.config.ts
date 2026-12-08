import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `npm run dev` serves the portal with hot reload; the API stays on `wrangler dev` (PLUMB_API, default :8787).
const api = process.env.PLUMB_API || "http://127.0.0.1:8787";

export default defineConfig({
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 900 },
  server: { proxy: { "/v1": api, "/oauth": api, "/webhooks": api } },
});
