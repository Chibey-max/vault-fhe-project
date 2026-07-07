import { defineConfig } from "vite";
import wasm from "vite-plugin-wasm";
import topLevelAwait from "vite-plugin-top-level-await";

// The Zama relayer SDK ships a WASM module for client-side FHE encryption —
// these two plugins are required or the browser build will fail to load it.
// (Same requirement documented in zama-ai/fhevm-react-template.)
export default defineConfig({
  plugins: [wasm(), topLevelAwait()],
  optimizeDeps: {
    exclude: ["@zama-fhe/relayer-sdk"],
  },
  server: {
    port: 5173,
  },
});
