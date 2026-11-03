import path from 'node:path';
import { defineConfig } from 'vitest/config';

// Unit tests for pure frontend logic (recipient parsing, schedule estimates).
export default defineConfig({
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
  test: { environment: 'node', include: ['src/**/*.test.ts'] },
});
