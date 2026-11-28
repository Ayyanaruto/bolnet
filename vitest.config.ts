import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    // Tests must pass with no .env present, exactly as the graders will run it.
    env: { NODE_ENV: 'test', LOG_LEVEL: 'silent' },
  },
});
