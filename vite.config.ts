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
  },
}));
