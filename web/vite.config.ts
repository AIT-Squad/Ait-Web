import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Dev proxy: vite (5174) → ait-web server (default 8787, AIT_WEB_PORT when the
// launcher picked a different port). The proxy never injects the token — the
// browser sends x-ait-token itself (open the "Dev URL" printed by
// `npm run dev`, i.e. `ait-pi/pi/launcher.mjs start --dev`), so a hostile page
// cannot ride the proxy (CSRF). Host/Origin are forwarded unchanged; the
// server allows them only because --dev sets AIT_WEB_DEV_ORIGIN=http://127.0.0.1:5174.
const webPort = process.env.AIT_WEB_PORT ?? "8787";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: 5174,
    strictPort: true,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${webPort}`,
        changeOrigin: false,
      },
    },
  },
});
