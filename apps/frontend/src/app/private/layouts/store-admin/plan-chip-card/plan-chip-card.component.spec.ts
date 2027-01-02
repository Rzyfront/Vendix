import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { AiUsageStatusService } from '../../../../core/services/ai-usage-status.service';
import { SubscriptionFacade } from '../../../../core/store/subscription/subscription.facade';
import { aiPool, aiWindow } from '../../../../shared/components/ai-usage/ai-usage.fixtures';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { PlanChipCardComponent } from './plan-chip-card.component';

describe('QUI-1476 · tarjeta del chip del plan', () => {
  const current = signal<Record<string, unknown> | null>(null);

  async function show(sub: Record<string, unknown> | null): Promise<HTMLElement> {
    current.set(sub);
    TestBed.configureTestingModule({
      imports: [PlanChipCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: SubscriptionFacade, useValue: { current } },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` } },
        {
          provide: AiUsageStatusService,
          useValue: {
            pool: signal(aiPool([aiWindow('window', 38), aiWindow('week', 42), aiWindow('month', 31)])),
            loaded: () => true,
            failed: () => false,
            ensure: () => Promise.resolve(),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(PlanChipCardComponent);
    fixture.componentRef.setInput('planName', 'Plan Demo');
    fixture.componentRef.setInput('cyclePercent', 21);
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }
  const billing = (el: HTMLElement) =>
    el.querySelector('[data-testid="plan-chip-billing"]')?.textContent?.trim().replace(/\s+/g, ' ');

  it('plan, próximo cobro, tres ventanas y los dos enlaces', async () => {
    const el = await show({ state: 'active', current_period_end: '2100-01-16T12:00:00', effective_price: 50000 });
    expect(el.textContent).toContain('Plan Demo');
    expect(el.textContent).toContain('21 % del ciclo');
    expect(billing(el)).toBe('Próximo cobro: 16 ene. · $50000');
    expect(el.querySelectorAll('[data-window]').length).toBe(3);
    expect(Array.from(el.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual([
      '/admin/ai-usage',
      '/admin/subscription',
    ]);
  });

  it('muestra el plan de regalo mientras se usa', async () => {
    const sub = { state: 'active', current_period_end: '2100-02-16T12:00:00', effective_price: 50000 };
    const gift = (el: HTMLElement) =>
      el.querySelector('[data-testid="plan-chip-gift"]')?.textContent?.trim();
    expect(
      gift(
        await show({ ...sub, reward_plan: { id: 2, name: 'Pro' }, reward_plan_until: '2100-01-16T12:00:00' }),
      ),
    ).toBe('Regalo: plan Pro hasta el 16 ene.');
    TestBed.resetTestingModule();
    expect(gift(await show({ ...sub, reward_plan: null, reward_plan_until: null }))).toBeUndefined();
  });

  it('en prueba o con la cancelación programada no promete un cobro', async () => {
    expect(billing(await show({ state: 'trial', trial_ends_at: '2100-01-16T12:00:00', effective_price: 50000 }))).toBe(
      'Prueba hasta el 16 ene.',
    );
    TestBed.resetTestingModule();
    expect(
      billing(
        await show({
          state: 'active',
          current_period_end: '2100-01-16T12:00:00',
          scheduled_cancel_at: '2100-01-16T12:00:00',
          effective_price: 50000,
        }),
      ),
    ).toBe('Activo hasta el 16 ene.');
  });

  it('un plan gratis no habla de cobros', async () => {
    expect(
      billing(await show({ state: 'active', current_period_end: '2100-01-16T12:00:00', effective_price: '0' })),
    ).toBeUndefined();
  });

  for (const state of ['grace_soft', 'grace_hard']) {
    it(`en mora (${state}) dice desde cuándo está pendiente el cobro`, async () => {
      expect(
        billing(await show({ state, current_period_end: '2026-01-16T12:00:00', effective_price: 50000 })),
      ).toBe('Cobro pendiente desde el 16 ene. · $50000');
    });
  }

  it('sin plan no habla de cobros', async () => {
    expect(billing(await show(null))).toBeUndefined();
  });
});
