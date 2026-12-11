import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 25_000,
    hookTimeout: 30_000,
    coverage: {
      reporter: ['text', 'lcov', 'cobertura'],
      include: [
        'src/modules/**/*.ts',
        'src/plugins/*.ts',
        'src/infrastructure/database/database.ts',
        'src/infrastructure/outbox/processor.ts',
        'src/infrastructure/outbox/repository.ts',
        'src/infrastructure/messaging/contracts.ts',
        'src/infrastructure/messaging/result-handler.ts',
      ],
    },
  },
});
