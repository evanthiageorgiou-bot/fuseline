import { defineConfig } from 'vite';

/** Bundles the Node server to dist-server/index.js. */
export default defineConfig({
  publicDir: false,
  build: { ssr: 'src/server/index.ts', outDir: 'dist-server', target: 'node20', emptyOutDir: true, rollupOptions: { output: { entryFileNames: 'index.js' } } },
});
