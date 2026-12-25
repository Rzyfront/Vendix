import { Component, model, output, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import {
  type AiPoolStatusView,
  type AiUsageReport,
  SubscriptionAccessService,
} from '../../../../../../../core/services/subscription-access.service';
import { AiPoolMeterComponent } from '../../../../../../../shared/components/ai-tier-badge/ai-pool-meter.component';
import { AiTopupModalComponent } from '../../../../subscription/components/ai-topup/ai-topup-modal.component';
import { phoneLayout } from '../../../../../../../shared/testing/phone-layout';
import type { ImportRunView } from '../../../../../../../shared/constants/imports-contract';
import { importRunViewFixture } from '../../state/import-run.testing';
import { ImportAiUsageChipComponent } from './import-ai-usage-chip.component';

/** Stand-in of the purchase dialog: covers the screen like the real one. */
@Component({
  selector: 'app-ai-topup-modal',
  standalone: true,
  template: `<div data-testid="topup" class="fixed inset-0"></div>
    <button type="button" data-testid="buy" (click)="purchased.emit()"></button>`,
})
class TopupModalStub {
  readonly isOpen = model<boolean>(false);
  readonly purchased = output<void>();
}

/** The chip where «Revisar» puts it: a sticky bar with its own stacking, under a header that paints above it. */
@Component({
  standalone: true,
  imports: [ImportAiUsageChipComponent],
  template: `
    <header style="position: fixed; inset: 0 0 auto 0; height: 64px; z-index: 35"></header>
    <div class="sticky bottom-0 z-10">
      @if (shown()) {
        <app-import-ai-usage-chip [run]="run()" (topupPurchased)="topups = topups + 1" />
      }
    </div>
  `,
})
class BarHost {
  readonly run = signal<ImportRunView>(importRunViewFixture());
  readonly shown = signal(true);
  topups = 0;
}

const MONTH_CAP = 1_000_000;

const poolOf = (cap = MONTH_CAP, over: Partial<AiPoolStatusView> = {}): AiPoolStatusView => ({
  tier: 'esencial',
  tier_label: 'IA Esencial',
  tier_icon: 'sparkles',
  windows: (['window', 'week', 'month'] as const).map((key) => ({
    key,
    tokens_used: 0,
    tokens_cap: key === 'month' ? cap : Math.round(cap / 4),
    approx_messages_used: 0,
    approx_messages_cap: 10,
    percent: 0,
    level: 'ok' as const,
    resets_at: null,
  })),
  level: 'ok',
  paused_by: null,
  paused_until: null,
  warning: null,
  ...over,
});

/** Without a balance: `failed` = no answer at all; else the store answered that it has none. */
const reportOf = (ai_pool?: AiPoolStatusView, failed = !ai_pool): AiUsageReport => ({
  periodStart: failed ? null : '2026-12-01T00:00:00.000Z',
  consumption: null,
  ...(ai_pool ? { ai_pool } : {}),
});

const runWith = (ai_tokens: number, patch: Partial<ImportRunView> = {}): ImportRunView => {
  const base = importRunViewFixture(patch);
  return { ...base, counters: { ...base.counters, ai_tokens } };
};

/**
 * Como encargado de una tienda, en una importación, quiero ver cuánto de mi
 * saldo de IA lleva gastado y abrir el detalle, para decidir si sigo usándola.
 */
describe('Chip de IA usada (u5-07, §14.4, §14.13)', () => {
  let fixture: ComponentFixture<BarHost>;
  let usage: jasmine.Spy<() => Promise<AiUsageReport>>;

  const chip = (): HTMLButtonElement =>
    (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('app-import-ai-usage-chip button')!;
  const chipText = (): string => chip().textContent!.trim();
  const dialog = (): HTMLElement | null => document.querySelector<HTMLElement>('[role="dialog"]');
  const meter = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-testid="ai-pool-meter"]');

  async function settle(): Promise<void> {
    fixture.detectChanges();
    // The balance answers in a promise the fixture does not track.
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function render(run: ImportRunView, report: AiUsageReport = reportOf(poolOf())): Promise<void> {
    usage = jasmine.createSpy('getAiUsageReport').and.resolveTo(report);
    TestBed.configureTestingModule({
      imports: [BarHost],
      providers: [{ provide: SubscriptionAccessService, useValue: { getAiUsageReport: usage } }],
    });
    TestBed.overrideComponent(AiPoolMeterComponent, {
      remove: { imports: [AiTopupModalComponent] },
      add: { imports: [TopupModalStub] },
    });
    fixture = TestBed.createComponent(BarHost);
    document.body.appendChild(fixture.nativeElement);
    fixture.componentInstance.run.set(run);
    await settle();
  }

  async function openDialog(): Promise<void> {
    chip().click();
    await settle();
  }

  afterEach(() => {
    fixture.destroy();
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.style.removeProperty('--color-primary');
  });

  it('es un button que anuncia un diálogo, con «IA · 4 %» y su aria-label', async () => {
    await render(runWith(40_000));
    expect(chip().type).toBe('button');
    expect(chip().getAttribute('aria-haspopup')).toBe('dialog');
    expect(chipText()).toBe('IA · 4 %');
    expect(chip().getAttribute('aria-label')).toBe('IA usada: 4 % de tu saldo');
    expect(chip().querySelector('app-icon')).not.toBeNull();
  });

  it('bajo 1 % dice «menos del 1 %» y sin uso, 0 %', async () => {
    await render(runWith(3_000));
    expect(chipText()).toBe('IA · menos del 1 %');
    expect(chip().getAttribute('aria-label')).toBe('IA usada: menos del 1 % de tu saldo');
    fixture.componentInstance.run.set(runWith(0));
    await settle();
    expect(chipText()).toBe('IA · 0 %');
  });

  it('sube con los contadores que trae el progreso, sin volver a pedir el saldo', async () => {
    await render(runWith(10_000, { status: 'analyzing' }));
    expect(chipText()).toBe('IA · 1 %');
    fixture.componentInstance.run.set(runWith(120_000, { status: 'analyzing' }));
    await settle();
    expect(chipText()).toBe('IA · 12 %');
    expect(usage).toHaveBeenCalledTimes(1);
  });

  const unavailable: [string, Partial<ImportRunView>, string][] = [
    [
      'ai_unavailable',
      { status: 'needs_input', needs_input_reason: 'ai_unavailable' },
      'Tu plan no incluye saldo de IA',
    ],
    [
      'subscription_state',
      { status: 'needs_input', needs_input_reason: 'subscription_state' },
      'Tu suscripción no está activa: no podemos usar IA ni cargar datos',
    ],
    ['un plan sin IA después de «Seguir sin IA»', { ai_plan_enabled: false }, 'Tu plan no incluye saldo de IA'],
  ];
  for (const [name, patch, reason] of unavailable) {
    it(`con ${name} dice «no disponible», sin porcentaje, y el diálogo explica por qué`, async () => {
      await render(runWith(40_000, patch));
      expect(chipText()).toBe('IA · no disponible');
      expect(chip().getAttribute('aria-label')).toBe('IA no disponible');
      await openDialog();
      expect(dialog()!.textContent).toContain(reason);
      expect(dialog()!.textContent).not.toContain('%');
      expect(meter()).toBeNull();
    });
  }

  it('abre «Tu saldo de IA» con el medidor y lo que usó esta importación', async () => {
    await render(runWith(40_000));
    await openDialog();
    const title = document.getElementById(dialog()!.getAttribute('aria-labelledby')!);
    expect(title!.textContent!.trim()).toBe('Tu saldo de IA');
    expect(dialog()!.textContent).toContain('Esta importación usó 4 % de tu saldo');
    expect(meter()!.textContent).toContain('Este mes');
    expect(usage).toHaveBeenCalledTimes(2);
  });

  it('Esc cierra el diálogo y el foco vuelve al chip', async () => {
    await render(runWith(40_000));
    await openDialog();
    expect(dialog()!.contains(document.activeElement)).toBeTrue();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await settle();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(chip());
  });

  it('desde la barra fija el diálogo queda dentro de la pantalla y por encima del encabezado', async () => {
    await render(runWith(40_000));
    await openDialog();
    const box = dialog()!.getBoundingClientRect();
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(box.right).toBeLessThanOrEqual(window.innerWidth);
    // A point of the header: what is painted on top there belongs to the dialog.
    const top = document.elementFromPoint(window.innerWidth / 2, 10);
    expect(top!.closest('[data-vendix-modal-wrapper]')).not.toBeNull();
  });

  it('en un teléfono de 390 px el diálogo ocupa toda la pantalla', async () => {
    await render(runWith(40_000));
    await openDialog();
    const wrapper = document.querySelector<HTMLElement>('[data-vendix-modal-wrapper]')!;
    const phone = await phoneLayout(wrapper, { root: '[role="dialog"]', width: 390 });
    // The phone of the helper is 640 px high.
    expect(phone).toEqual({ viewportWidth: 390, height: 640, clipped: [] });
  });

  it('la compra de saldo cubre la pantalla y al acreditarse vuelve a leer el saldo y avisa', async () => {
    await render(runWith(40_000), reportOf(poolOf(MONTH_CAP, { level: 'paused', paused_by: 'month' })));
    await openDialog();
    document.querySelector<HTMLButtonElement>('[data-testid="ai-pool-topup-button"] button')!.click();
    await settle();
    const topup = document.querySelector('[data-testid="topup"]')!.getBoundingClientRect();
    expect(Math.round(topup.width)).toBe(document.documentElement.clientWidth);
    expect(Math.round(topup.height)).toBe(document.documentElement.clientHeight);
    document.querySelector<HTMLButtonElement>('[data-testid="buy"]')!.click();
    await settle();
    expect(usage).toHaveBeenCalledTimes(3);
    expect(fixture.componentInstance.topups).toBe(1);
  });

  it('si no se pudo leer el saldo no inventa un porcentaje y deja reintentar', async () => {
    await render(runWith(40_000), reportOf());
    expect(chipText()).toBe('IA');
    expect(chip().getAttribute('aria-label')).toBe('Ver tu saldo de IA');
    await openDialog();
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toContain('No pudimos cargar tu saldo de IA');
    usage.and.resolveTo(reportOf(poolOf()));
    Array.from(dialog()!.querySelectorAll('button'))
      .find((button) => button.textContent!.trim() === 'Reintentar')!
      .click();
    await settle();
    expect(meter()).not.toBeNull();
    expect(chipText()).toBe('IA · 4 %');
  });

  const retryButton = (): HTMLButtonElement | undefined =>
    Array.from(dialog()!.querySelectorAll('button')).find((button) => button.textContent!.trim() === 'Reintentar');

  it('una tienda sin saldo de IA lo dice con su texto, sin «Reintentar»', async () => {
    await render(runWith(0), reportOf(undefined, false));
    await openDialog();
    expect(dialog()!.textContent).toContain('Tu tienda no tiene un saldo de IA para mostrar');
    expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
    expect(retryButton()).toBeUndefined();
  });

  it('con el tope del mes en 0 dice «no disponible»', async () => {
    await render(runWith(0), reportOf(poolOf(0)));
    expect(chipText()).toBe('IA · no disponible');
    await openDialog();
    expect(dialog()!.textContent).toContain('Tu plan no incluye saldo de IA');
  });

  it('«Reintentar» conserva el foco dentro del diálogo: mientras carga, si falla y si funciona', async () => {
    await render(runWith(40_000), reportOf());
    await openDialog();
    let answer!: (report: AiUsageReport) => void;
    usage.and.callFake(() => new Promise((resolve) => (answer = resolve)));

    const retry = retryButton()!;
    retry.focus();
    retry.click();
    await settle();
    expect(dialog()!.textContent).toContain('Cargando tu saldo de IA');
    expect(document.activeElement).toBe(retry);
    answer(reportOf());
    await settle();
    expect(document.activeElement).toBe(retry);

    retry.click();
    await settle();
    answer(reportOf(poolOf()));
    await settle();
    expect(meter()).not.toBeNull();
    expect(retryButton()).toBeUndefined();
    expect(document.activeElement).toBe(dialog());
  });

  it('al salir de la pantalla no deja el diálogo en la página', async () => {
    await render(runWith(40_000));
    await openDialog();
    fixture.componentInstance.shown.set(false);
    await settle();
    expect(dialog()).toBeNull();
    expect(document.querySelector('body > app-modal')).toBeNull();
  });

  it('usa los colores de IA de la marca y se lee en claro y en oscuro', async () => {
    await render(runWith(40_000));
    const root = document.documentElement;
    const seen = new Set<string>();
    for (const theme of ['light', 'dark']) {
      for (const brand of ['#2f6f4e', '#1d4ed8', '#facc15', '#9f1239']) {
        root.setAttribute('data-theme', theme);
        root.style.setProperty('--color-primary', brand);
        const css = getComputedStyle(chip());
        seen.add(css.color);
        const surface = getComputedStyle(root).getPropertyValue('--color-surface').trim();
        expect(contrast(css.color, surface)).withContext(`${theme} ${brand}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(seen.size).toBe(8);
  });
});

/** WCAG contrast of two CSS colors, painted so any color space works. */
function contrast(a: string, b: string): number {
  const luminance = (color: string): number => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, bl] = Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3), (channel) => {
      const value = channel / 255;
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}
