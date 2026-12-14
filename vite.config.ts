import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('.', import.meta.url));
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

// @enaium/openh264-kmp declares `const location` inside loadBytes(). Our UMD
// build defines import.meta.url as location.href, which then hits the TDZ of
// that local binding. Rename it before bundling.
const fixOpenH264Glue = {
  name: 'fluxkit-fix-openh264-glue',
  enforce: 'pre' as const,
  transform(code: string, id: string) {
    if (!id.includes('openh264_kmp_glue.js')) return null;
    const fixed = code
      .replace(/\bconst location\b/g, 'const wasmLocation')
      .replace(/\breadFile\(location\)/g, 'readFile(wasmLocation)')
      .replace(/\bfetch\(location\)/g, 'fetch(wasmLocation)')
      .replace(/new URL\(['"]\.\/openh264_wasm\.wasm['"], import\.meta\.url\)/g, 'OPENH264_WASM_URL');
    return `const OPENH264_WASM_URL = new URL('./openh264_wasm.wasm', import.meta.url);\n${fixed}`;
  },
};

export default defineConfig(({ command }) => ({
  plugins: [fixOpenH264Glue],
  root: command === 'build' ? rootDir : `${rootDir}demo`,
  define: {
    __FLUXKIT_VERSION__: JSON.stringify(pkg.version),
    'import.meta.url':
      '(typeof globalThis.location !== "undefined" ? globalThis.location.href : "http://localhost/")',
  },
  publicDir: command === 'build' ? false : `${rootDir}demo/public`,
  build: {
    outDir: `${rootDir}dist`,
    emptyOutDir: true,
    sourcemap: true,
    target: 'es2020',
    lib: {
      entry: `${rootDir}src/index.ts`,
      name: 'FluxKit',
      formats: ['es', 'umd'],
      fileName: (format) => (format === 'umd' ? 'fluxkit.umd.cjs' : 'fluxkit.js'),
    },
    rollupOptions: {
      output: { exports: 'named', inlineDynamicImports: true },
    },
  },
  optimizeDeps: {
    exclude: ['@libav.js/variant-default', '@yume-chan/libde265', '@yume-chan/h264bsd'],
  },
  server: {
    port: 5173,
    open: false,
    // Optional dev-only reverse proxy for streams behind a self-signed
    // certificate:
    //   FLUXKIT_DEV_PROXY_TARGET=https://192.168.1.10 npx vite
    //   -> /zlm/live/x.flv proxied to https://192.168.1.10/zlm/live/x.flv
    proxy: process.env.FLUXKIT_DEV_PROXY_TARGET
      ? {
          '/zlm': {
            target: process.env.FLUXKIT_DEV_PROXY_TARGET,
            changeOrigin: true,
            secure: false,
            ws: true,
          },
        }
      : undefined,
  },
}));
