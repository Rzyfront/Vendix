import { defineConfig } from '@playwright/test';

/**
 * QUI-1492 · Recorrido de la tarjeta de fidelidad. Solo corre en
 * `.github/workflows/loyalty-e2e.yml`, contra una base desechable con datos inventados:
 * todo nombre de dominio se resuelve en la propia máquina, nada sale a internet.
 */
export default defineConfig({
  testDir: '.',
  // No se llama `.spec.ts` para que la suite general de `e2e/` no lo recoja.
  testMatch: /recorrido\.ts$/,
  timeout: 420_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: `${process.env.E2E_OUT ?? '/tmp/loyalty-e2e'}/fallos`,
  use: {
    channel: 'chrome',
    baseURL: 'https://vendix.com',
    ignoreHTTPSErrors: true,
    locale: 'es-CO',
    timezoneId: 'America/Bogota',
    screenshot: 'only-on-failure',
    actionTimeout: 20_000,
    navigationTimeout: 60_000,
    launchOptions: { args: ['--host-resolver-rules=MAP * 127.0.0.1:8443', '--ignore-certificate-errors'] },
  },
});
