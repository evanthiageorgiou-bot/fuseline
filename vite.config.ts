import { defineConfig } from 'vite';

/** Set for hosts that only serve files, such as GitHub Pages: no game server, so the client offers bots only. */
const staticHost = process.env.STATIC_HOST === '1';

export default defineConfig({
  // Relative, so the build also works from a subfolder.
  base: './',
  define: { __STATIC_HOST__: JSON.stringify(staticHost) },
  build: { target: 'es2022', chunkSizeWarningLimit: 4000, sourcemap: !staticHost },
  worker: { format: 'es' },
  server: { port: 5173, proxy: { '/ws': { target: 'ws://localhost:8080', ws: true } } },
});
