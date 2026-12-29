import { Component, model, output } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AiPoolMeterComponent } from './ai-pool-meter.component';
import { AiTopupModalComponent } from '../../../private/modules/store/subscription/components/ai-topup/ai-topup-modal.component';

/** Stand-in for the purchase modal (its own spec covers the purchase). */
@Component({ selector: 'app-ai-topup-modal', standalone: true, template: '' })
class TopupModalStub {
  readonly isOpen = model<boolean>(false);
  readonly purchased = output<unknown>();
}
import type {
  AiPoolStatusView,
  AiPoolWindowView,
} from '../../../core/services/subscription-access.service';

/** cuotas-ia-planes T4 — the store's AI pool meter (R8, R9, R16, R26, R29). */
describe('AiPoolMeterComponent', () => {
  const win = (
    key: AiPoolWindowView['key'],
    used: number,
    cap: number,
    level: AiPoolWindowView['level'] = 'ok',
    resets_at: string | null = '2026-12-15T14:00:00.000Z',
  ): AiPoolWindowView => ({
    key,
    tokens_used: used,
    tokens_cap: cap,
    approx_messages_used: Math.floor(used / 200_000),
    approx_messages_cap: Math.floor(cap / 200_000),
    percent: Math.min(100, Math.floor((used / cap) * 100)),
    level,
    resets_at,
  });

  const status = (over: Partial<AiPoolStatusView> = {}): AiPoolStatusView => ({
    tier: 'esencial',
    tier_label: 'IA Esencial',
    tier_icon: 'sparkles',
    windows: [
      win('month', 10_000_000, 50_000_000),
      win('week', 2_000_000, 22_500_000),
      win('window', 0, 10_000_000, 'ok', null),
    ],
    level: 'ok',
    paused_by: null,
    paused_until: null,
    warning: null,
    ...over,
  });

  const setup = (s: AiPoolStatusView | null) => {
    TestBed.configureTestingModule({ imports: [AiPoolMeterComponent] });
    TestBed.overrideComponent(AiPoolMeterComponent, {
      remove: { imports: [AiTopupModalComponent] },
      add: { imports: [TopupModalStub] },
    });
    const fixture = TestBed.createComponent(AiPoolMeterComponent);
    fixture.componentRef.setInput('status', s);
    fixture.detectChanges();
    return fixture;
  };
  const render = (s: AiPoolStatusView | null) =>
    setup(s).nativeElement as HTMLElement;

  const monthFull = () => [
    win('month', 50_000_000, 50_000_000, 'paused', '2026-12-15T14:00:00.000Z'),
    win('week', 2_000_000, 22_500_000),
    win('window', 0, 10_000_000, 'ok', null),
  ];

  it('shows 5 h, week and month in that order with tokens, messages and %', () => {
    const el = render(status());
    const keys = Array.from(el.querySelectorAll('li')).map((li) =>
      li.getAttribute('data-window'),
    );
    expect(keys).toEqual(['window', 'week', 'month']);
    const text = el.textContent ?? '';
    expect(text).toContain('Últimas 5 horas');
    expect(text).toContain('10 M / 50 M tokens · 20 %');
    expect(text).toContain('~50 de ~250 mensajes');
    expect(text).toContain('Empieza con tu próximo uso');
    expect(text).toContain('Se libera el');
    expect(text).toContain('IA Esencial');
  });

  it('80 %: shows the notice', () => {
    const el = render(
      status({ level: 'warning', warning: 'Tu tienda lleva el 80 % del tope de IA de la semana de su plan.' }),
    );
    expect(el.querySelector('[data-testid="ai-pool-warning"]')?.textContent).toContain('80 %');
  });

  it('100 %: shows the pause message', () => {
    const el = render(
      status({
        level: 'paused',
        paused_message: 'Tu tienda alcanzó el tope de IA del mes de su plan. La IA se reactiva en 13 días.',
      }),
    );
    expect(el.querySelector('[data-testid="ai-pool-paused"]')?.textContent).toContain(
      'tope de IA del mes',
    );
  });

  it('100 %: offers «Recargar tokens» and opens the top-up modal (r2 P2-2)', () => {
    const fixture = setup(
      status({
        level: 'paused',
        windows: monthFull(),
        paused_message: 'Tu tienda alcanzó el tope de IA del mes de su plan.',
      }),
    );
    const el = fixture.nativeElement as HTMLElement;
    const host = el.querySelector('[data-testid="ai-pool-topup-button"]');
    expect(host?.textContent).toContain('Recargar tokens');
    expect(el.querySelector('app-ai-topup-modal')).toBeNull();

    (host!.querySelector('button') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('app-ai-topup-modal')).not.toBeNull();
    expect(fixture.componentInstance.topupOpen()).toBeTrue();
  });

  it('plan full but the top-up pays: says so instead of the pause (r2 P2-1)', () => {
    const el = render(
      status({
        level: 'paused',
        windows: monthFull(),
        source: 'topup',
        topup_tokens: 99_700_000,
      }),
    );
    expect(el.querySelector('[data-testid="ai-pool-paused"]')).toBeNull();
    expect(el.querySelector('[data-testid="ai-pool-topup"]')?.textContent?.trim()).toBe(
      'Tu plan llegó al tope; la IA sigue con tu recarga (99,7 M tokens)',
    );
  });

  it('plan without AI (API plan): no meter', () => {
    const el = render(status({ tier: null }));
    expect(el.querySelector('[data-testid="ai-pool-meter"]')).toBeNull();
  });
});
