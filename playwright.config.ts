import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  use: { baseURL: 'http://localhost:3055', channel: 'chrome', viewport: { width: 1280, height: 860 } },
  webServer: { command: 'npm run build && npm run demo', env: { PORT: '3055', DB_PATH: '/tmp/dropship-e2e.db' }, url: 'http://localhost:3055/api/products' },
})
