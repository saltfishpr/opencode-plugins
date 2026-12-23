import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    extensions: [".ts", ".mts", ".js", ".mjs", ".tsx", ".jsx", ".json"],
  },
});
