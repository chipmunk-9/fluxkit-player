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
      external: ['@yume-chan/libde265', '@yume-chan/h264bsd'],
      output: { exports: 'named' },
    },
  },
  optimizeDeps: {
    exclude: ['@libav.js/variant-default', '@yume-chan/libde265', '@yume-chan/h264bsd'],
  },
  server: {
    port: 5173,
    open: false,
    proxy: {
      // Dev-only workaround for streams behind a self-signed HTTPS cert:
      // /zlm/live/x.flv -> https://172.16.1.54/zlm/live/x.flv
      // Remove this and use a trusted certificate in production.
      '/zlm': {
        target: process.env.FLUXKIT_ZLM_TARGET || 'https://172.16.1.54',
        changeOrigin: true,
        secure: false,
        ws: true,
      },
    },
  },
}));
