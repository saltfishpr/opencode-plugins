import { gui } from "@opencode/plugin/gui/vite";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [gui({ outFile: "dist/gui-experimental.cjs" })] });
