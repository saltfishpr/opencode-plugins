import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    extensions: [".ts", ".mts", ".js", ".mjs", ".tsx", ".jsx", ".json"],
    alias: {
      "@opencode/plugin": fileURLToPath(new URL("./test/stubs/opencode-plugin.ts", import.meta.url)),
      "@opencode/ui": fileURLToPath(new URL("./test/stubs/opencode-ui.ts", import.meta.url)),
    },
  },
});
