import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'companion/*.test.ts'],
    environment: 'node'
  }
});
