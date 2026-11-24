import { defineConfig } from "vite";

const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

/**
 * The console is served by the control plane from the same origin in
 * production. During development every `/api` request is proxied to the local
 * control plane so relative URLs work in both modes.
 */
export default defineConfig({
  server: {
    headers: isolationHeaders,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:7777",
      },
    },
  },
  preview: {
    headers: isolationHeaders,
  },
  optimizeDeps: {
    exclude: ["@sqlite.org/sqlite-wasm"],
  },
  worker: {
    format: "es",
  },
  build: {
    outDir: "dist",
    target: "es2022",
  },
});
