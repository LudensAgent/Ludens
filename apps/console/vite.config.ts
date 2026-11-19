import { defineConfig } from "vite";

/**
 * The console is served by the control plane from the same origin in
 * production. During development every `/api` request is proxied to the local
 * control plane so relative URLs work in both modes.
 */
export default defineConfig({
  server: {
    proxy: {
      "/api": {
        target: "http://127.0.0.1:7777",
      },
    },
  },
  build: {
    outDir: "dist",
  },
});
