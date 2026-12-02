import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { registerLocaleData } from '@angular/common';
import localeEsCO from '@angular/common/locales/es-CO';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { PricingComponent } from './pricing.component';
import { PublicPlan, PublicPlansService } from './services/public-plans.service';

registerLocaleData(localeEsCO, 'es-CO');

const plan = (id: number, name: string, extra: Record<string, unknown>): PublicPlan =>
  ({
    id,
    code: `p${id}`,
    name,
    base_price: 69900,
    currency: 'COP',
    billing_cycle: 'monthly',
    features: [],
    ...extra,
  }) as unknown as PublicPlan;

/** cuotas-ia-planes (R5, R6, R7, R25, R33): AI badge on each public pricing card. */
describe('PricingComponent AI badge', () => {
  const data = [
    plan(1, 'Emprendedor', { ai_pool: { tier: 'esencial' } }),
    plan(2, 'Empresarial Pro', { ai_pool: { tier: 'potenciada' } }),
    plan(3, 'IA Business', { ai_pool: { tier: 'turbo' } }),
    plan(4, 'Plan API', { ai_pool: { tier: null } }),
    plan(5, 'Sin dato del backend', { code: 'ia-business-monthly' }),
  ];

  async function render(): Promise<HTMLElement> {
    spyOn(PricingComponent.prototype as unknown as { jsonLdOrigin: () => string | null }, 'jsonLdOrigin')
      .and.returnValue(null);
    await TestBed.configureTestingModule({
      imports: [PricingComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([{ path: '**', children: [] }]),
        { provide: PublicPlansService, useValue: { list$: of({ success: true, data }) } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(PricingComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  function badgeOf(el: HTMLElement, name: string): string | null {
    const card = Array.from(el.querySelectorAll('app-pricing-card')).find(
      (c) => c.querySelector('h3')?.textContent?.trim() === name,
    );
    expect(card).withContext(name).toBeTruthy();
    return card!.querySelector('app-ai-plan-badge [data-level]')?.textContent?.trim() ?? null;
  }

  it('shows the exact badge text per plan level and none for the API plan', async () => {
    const el = await render();
    expect(badgeOf(el, 'Emprendedor')).toBe('IA Esencial');
    expect(badgeOf(el, 'Empresarial Pro')).toBe('IA x5 Potenciada');
    expect(badgeOf(el, 'IA Business')).toBe('IA x10 Turbo');
    expect(badgeOf(el, 'Plan API')).toBeNull();
    expect(badgeOf(el, 'Sin dato del backend')).toBe('IA x10 Turbo');
  });

  it('keeps the prices and never says «ilimitado» or uses emojis in the badges', async () => {
    const el = await render();
    const cards = el.querySelectorAll('app-pricing-card');
    expect(cards.length).toBe(5);
    cards.forEach((c) => expect(c.textContent).toContain('69.900'));
    const badges = Array.from(el.querySelectorAll('app-ai-plan-badge')).map((b) => b.textContent ?? '');
    for (const text of badges) {
      expect(text.toLowerCase()).not.toContain('ilimitado');
      expect(/\p{Extended_Pictographic}/u.test(text)).toBeFalse();
    }
  });
});
