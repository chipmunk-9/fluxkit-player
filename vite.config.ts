import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig(({ command }) => ({
  root: command === 'build' ? rootDir : `${rootDir}demo`,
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
      external: ['@yume-chan/libde265', '@yume-chan/h264bsd', '@enaium/openh264-kmp'],
      output: { exports: 'named' },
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
