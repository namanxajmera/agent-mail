import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

const { STATE_DIR, BOOKING_HOSTS } = process.env;

export default defineConfig({
  // So that a local server answers for them too, e.g. with curl -H "Host: book.example.com".
  server: { allowedHosts: BOOKING_HOSTS?.split(",").filter(Boolean) ?? [] },
  plugins: [cloudflare({ inspectorPort: false, ...(STATE_DIR && { persistState: { path: STATE_DIR } }) })],
});
