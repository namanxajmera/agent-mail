import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

const { STATE_DIR } = process.env;

export default defineConfig({
  plugins: [cloudflare({ inspectorPort: false, ...(STATE_DIR && { persistState: { path: STATE_DIR } }) })],
});
