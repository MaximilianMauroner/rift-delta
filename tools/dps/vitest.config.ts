import { availableParallelism } from 'node:os'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('../../src', import.meta.url)),
    },
  },
  test: {
    include: ['tests/dps/**/*.test.{ts,tsx}'],
    maxWorkers: Math.max(1, availableParallelism() - 1),
    testTimeout: 30_000,
  },
})
