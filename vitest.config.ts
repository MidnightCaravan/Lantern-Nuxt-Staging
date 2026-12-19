import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Avoid writing Vite's dependency cache into a shared node_modules symlink.
  cacheDir: '.cache/vitest',
  test: {
    environment: 'node',
    globals: true,
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.ts'],
    clearMocks: true,
  },
})
