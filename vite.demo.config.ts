import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('.', import.meta.url));

// GitHub Pages build: the demo is a standalone SPA served from
// https://<user>.github.io/<repo>/, so assets need the repository base path.
export default defineConfig({
  root: `${rootDir}demo`,
  base: '/fluxkit-player/',
  publicDir: `${rootDir}demo/public`,
  build: {
    outDir: `${rootDir}demo-dist`,
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2020',
  },
  optimizeDeps: {
    exclude: ['@yume-chan/libde265', '@yume-chan/h264bsd', '@enaium/openh264-kmp'],
  },
});
