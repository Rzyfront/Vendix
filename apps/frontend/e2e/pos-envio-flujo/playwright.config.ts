import { defineConfig, devices } from '@playwright/test';

/**
 * pos-envio-flujo · config propia (solo stack LOCAL, un worker, serie).
 *
 * `E2E_FE_PORT` (opcional): cuando el `ng serve` de la rama bajo prueba no
 * está detrás de nginx en :4200 (p. ej. otro `ng serve` ya ocupa ese puerto),
 * Chromium resuelve `vendix.com` directo a `127.0.0.1:<puerto>` (HTTPS del
 * dev-server); `api.vendix.com` sigue yendo a nginx → backend local.
 */
const fePort = process.env.E2E_FE_PORT;

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts$/,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: process.env.E2E_OUTPUT_DIR ?? '/tmp/pos-envio-flujo-e2e-results',
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'https://vendix.com',
    ignoreHTTPSErrors: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 15_000,
    navigationTimeout: 45_000,
    launchOptions: fePort
      ? { args: [`--host-resolver-rules=MAP vendix.com 127.0.0.1:${fePort}`] }
      : undefined,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], channel: process.env.E2E_CHANNEL ?? 'chrome', viewport: { width: 1440, height: 900 } } }],
});
