import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('.', import.meta.url));
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

// GitHub Pages build: the demo is a standalone SPA served from
// https://<user>.github.io/<repo>/, so assets need the repository base path.
export default defineConfig({
  root: `${rootDir}demo`,
  define: { __FLUXKIT_VERSION__: JSON.stringify(pkg.version) },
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
