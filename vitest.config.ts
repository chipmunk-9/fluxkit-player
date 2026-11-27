import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      include: [
        'src/codec/**/*.ts',
        'src/crypto/**/*.ts',
        'src/demux/**/*.ts',
        'src/remux/**/*.ts',
        'src/pipeline/**/*.ts',
        'src/protocol/**/*.ts',
        'src/render/backlog.ts',
        'src/render/subtitles.ts',
        'src/source/abr.ts',
        'src/soft/**/*.ts',
        'src/utils/**/*.ts',
      ],
      exclude: ['src/**/*.d.ts'],
      thresholds: {
        statements: 40,
        branches: 25,
        functions: 40,
        lines: 40,
      },
    },
  },
});
