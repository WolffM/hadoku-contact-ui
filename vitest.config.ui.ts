import { defineConfig } from 'vitest/config'

/**
 * UI-side test config — runs in plain Node (not workerd).
 * For pure-function tests like timezone formatting, validation helpers, etc.
 * Heavy DOM rendering tests would need jsdom/@testing-library; not added yet.
 */
export default defineConfig({
  test: {
    // The json file is what CI's report-tests step reads (ci.yml).
    reporters: ['default', 'json'],
    outputFile: { json: 'reports/vitest-ui.json' },
    include: ['src/test/**/*.test.ts'],
    globals: true,
    // The fleet's CI budget (hadoku_site#774): a claw stalled under load runs a
    // 150 ms test past 5 s, so CI waits 30 s; locally the defaults still catch a hang.
    testTimeout: process.env.CI ? 30_000 : 5_000,
    hookTimeout: process.env.CI ? 30_000 : 10_000,
    environment: 'node'
  }
})
