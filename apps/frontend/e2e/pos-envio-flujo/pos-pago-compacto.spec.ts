import { test, expect, type Locator, type Page } from '@playwright/test';
import { HAS_DEMO_CREDENTIALS } from '../fixtures/demo-account';
import {
  closeCheckout,
  money,
  primaryCta,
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
 * Como cajero en el POS, quiero que el paso de pago se vea limpio: la
 * propina se maneja desde un solo chip compacto (sin botón «Propina» en el
 * encabezado) y los botones de método nunca se salen de su caja, aunque el
 * nombre sea largo.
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

  test('propina en un chip de 40-60 px: incluida, otro monto y quitar mueven el total', async ({ page }) => {
    const cobro = await openCobro(page);
    await expect(cobro.locator('.pf-mets .pf-met').first()).toBeVisible({ timeout: 15_000 });
    // El encabezado del pago ya no tiene el botón «Propina».
    await expect(cobro.locator('.pf-head .pf-tip')).toHaveCount(0);
    await expect(cobro.locator('.pf-head')).not.toContainText('Propina');

    const chip = cobro.locator('[data-testid="pos-tip-chip"]');
    test.skip(!(await chip.isVisible().catch(() => false)), 'La tienda no tiene propina activa');
    const height = async (): Promise<number> => (await chip.boundingBox())!.height;
    expect(await height()).toBeGreaterThanOrEqual(40);
    expect(await height()).toBeLessThanOrEqual(60);

    await cobro.getByRole('button', { name: /Efectivo/i }).first().click();
    const cta = primaryCta(page);
    // «Total a Pagar» del resumen del cobro (incluye la propina).
    const totalEl = page.locator('app-pos-checkout-shell .total-section .total-amount').first();
    const totalText = async (): Promise<string> => ((await totalEl.textContent()) ?? '').trim();
    const base = await totalText();

    // Incluida directo (si la tienda sugiere propina).
    const check = chip.locator('input[type="checkbox"]');
    if (await check.isVisible().catch(() => false)) {
      await check.check();
      await expect(chip.getByRole('button', { name: 'Quitar propina' })).toBeVisible();
      await expect.poll(totalText).not.toBe(base);
      expect(await height()).toBeLessThanOrEqual(60);
    }

    // Otro monto: editor en línea, Enter confirma y lo cierra.
    await chip.locator('.pf-tip-chip-btn').click();
    const input = cobro.getByLabel('Monto o porcentaje de propina');
    await expect(input).toBeVisible();
    await cobro.locator('.pf-tip-edit .pc-tip-mode-btn', { hasText: 'Monto' }).click();
    await input.fill('3000');
    await input.press('Enter');
    await expect(input).toBeHidden();
    await expect(chip.locator('.pf-tip-chip-btn')).toContainText(money(3000));
    if (await check.isVisible().catch(() => false)) await expect(check).not.toBeChecked();
    expect(await height()).toBeLessThanOrEqual(60);
    await expect.poll(totalText).not.toBe(base);
    await expect(cta).toBeEnabled();

    // Quitar: el cobro vuelve al valor sin propina.
    await chip.getByRole('button', { name: 'Quitar propina' }).click();
    await expect(chip.getByRole('button', { name: 'Quitar propina' })).toHaveCount(0);
    await expect.poll(totalText).toBe(base);
    await expect(cta).toBeEnabled();
    await closeCheckout(page);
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
