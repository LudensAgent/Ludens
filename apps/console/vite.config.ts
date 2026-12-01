import { defineConfig, type Plugin } from "vite";

function browserZlibStubPlugin(): Plugin {
  const stubId = "\0virtual:browser-zlib-stub";

  return {
    name: "browser-zlib-stub",
    enforce: "pre",
    resolveId(id) {
      if (id === "node:zlib" || id === "zlib") return stubId;
    },
    load(id) {
      if (id !== stubId) return;

      return `
export function deflateRawSync() {
  throw new Error("node:zlib deflateRawSync is not supported in browser builds");
}
export function inflateRawSync() {
  throw new Error("node:zlib inflateRawSync is not supported in browser builds");
}
`;
    },
  };
}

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
  plugins: [browserZlibStubPlugin()],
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
    plugins: () => [browserZlibStubPlugin()],
  },
  build: {
    outDir: "dist",
    target: "es2022",
  },
});
