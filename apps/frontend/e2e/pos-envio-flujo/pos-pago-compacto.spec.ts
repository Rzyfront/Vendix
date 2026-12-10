import { test, expect, type Locator, type Page } from '@playwright/test';
import { HAS_DEMO_CREDENTIALS } from '../fixtures/demo-account';
import {
  closeCheckout,
  goToCobro,
  login,
  openCheckout,
  openPosWithProduct,
  pickPedido,
  section,
  seedLocal,
} from './helpers';

/**
 * pos-envio-flujo · rafael-bugs — paso de pago compacto (notas 15:41-15:43).
 *
 * Como cajero en el POS, quiero que el paso de pago se vea limpio: los
 * botones de método nunca se salen de su caja, aunque el nombre sea largo.
 */

test.use({ ignoreHTTPSErrors: true });
test.describe.configure({ mode: 'default' });

/** Abre el cobro con el producto E2E y llega al paso Cobro (Para llevar). */
async function openCobro(page: Page): Promise<Locator> {
  await openPosWithProduct(page);
  const shell = await openCheckout(page);
  await pickPedido(shell, 'Para llevar');
  await goToCobro(page, shell);
  return section(shell, 'cobro');
}

/** Botones .pf-met que desbordan su caja (nombre + medidas). */
async function overflowingMethods(cobro: Locator): Promise<string[]> {
  return cobro.locator('.pf-mets .pf-met').evaluateAll((buttons) =>
    buttons
      .filter((b) => {
        if (b.scrollWidth > b.clientWidth) return true;
        const box = b.getBoundingClientRect();
        return Array.from(b.querySelectorAll<HTMLElement>('.pf-met-long, .pf-met-short'))
          .filter((l) => l.offsetParent !== null)
          .some((l) => l.getBoundingClientRect().right > box.right + 0.5);
      })
      .map((b) => `${(b as HTMLElement).title} (${b.scrollWidth}>${b.clientWidth})`),
  );
}

test.describe('POS · paso de pago compacto', () => {
  test.beforeAll(() => {
    if (HAS_DEMO_CREDENTIALS) seedLocal({ industry: 'retail', scheduled: false });
  });

  test.beforeEach(async ({ page }) => {
    test.skip(!HAS_DEMO_CREDENTIALS, 'E2E_EMAIL / E2E_PASSWORD requeridos');
    await login(page);
  });

  test('ningún botón de método desborda, ni con un nombre muy largo (1024/1280/1440/1920)', async ({ page }) => {
    const cobro = await openCobro(page);
    const mets = cobro.locator('.pf-mets .pf-met');
    await expect(mets.first()).toBeVisible({ timeout: 15_000 });

    // Simula un método de nombre muy largo sin tocar la BD (el nombre real
    // queda en el title del botón).
    const longName = 'Transferencia Bancaria Interbancaria Internacional de Prueba Local';
    await mets.last().evaluate((b, name) => {
      b.setAttribute('title', name);
      b.querySelectorAll('.pf-met-long, .pf-met-short').forEach((l) => (l.textContent = name));
    }, longName);

    for (const width of [1024, 1280, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(250);
      expect(await overflowingMethods(cobro), `desborde a ${width}px`).toEqual([]);
      await expect(mets.last()).toHaveAttribute('title', longName);
    }
    await closeCheckout(page);
  });
});
