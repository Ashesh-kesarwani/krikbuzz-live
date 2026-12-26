import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  // @krikbuzz/shared points at raw TypeScript source, so inline it in the production bundle.
  noExternal: ['@krikbuzz/shared'],
});
