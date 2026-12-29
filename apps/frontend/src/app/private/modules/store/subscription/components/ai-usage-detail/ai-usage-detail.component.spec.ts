import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Observable, of, throwError } from 'rxjs';

import { AiUsageStatusService } from '../../../../../../core/services/ai-usage-status.service';
import type { AiPoolStatusView } from '../../../../../../core/services/subscription-access.service';
import {
  aiPool,
  aiWindow,
} from '../../../../../../shared/components/ai-usage/ai-usage.fixtures';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { AiTopupService } from '../../services/ai-topup.service';
import { AiUsageDetail, AiUsageDetailService } from '../../services/ai-usage-detail.service';
import { AiUsageDetailComponent } from './ai-usage-detail.component';
import { dayBars, lowestTopupPrice, messagesWorth, usageRows } from './ai-usage-detail.util';

const windows = [aiWindow('window', 38), aiWindow('week', 42), aiWindow('month', 31)];

const detail = (): AiUsageDetail => ({
  windows,
  month: {
    tokens: 14_364_000,
    items: [
      { kind: 'voice', quantity: 4, unit: 'minute', tokens: 1_200_000, percent: 8 },
      { kind: 'chat', quantity: 62, unit: 'message', tokens: 11_000_000, percent: 72 },
      { kind: 'image', quantity: 6, unit: 'image', tokens: 2_100_000, percent: 14 },
      { kind: 'document', quantity: 0, unit: 'file', tokens: 0, percent: 0 },
      { kind: 'other', quantity: 40, unit: 'message', tokens: 64_000, percent: 0 },
    ],
    days: [
      { date: '2026-12-26', tokens: 4_000_000, messages: 17 },
      { date: '2026-12-27', tokens: 0, messages: 0 },
      { date: '2026-12-28', tokens: 2_000_000, messages: 1 },
    ],
    people: [
      { user_id: 1, name: 'Laura', percent: 60 },
      { user_id: null, name: 'Clientes en la tienda', percent: 40 },
      { user_id: null, name: 'Procesos automáticos', percent: 0 },
    ],
  },
  rates: [
    { kind: 'image', unit: 'image', tokens: 350_000, approx_messages: 1.8 },
    { kind: 'voice', unit: 'minute', tokens: 320_000, approx_messages: 1.6 },
  ],
});

describe('QUI-1476 · detalle del uso de IA', () => {
  const canManagePlan = signal(true);
  const pool = signal<AiPoolStatusView | null>(aiPool(windows));
  let response: Observable<AiUsageDetail>;
  let getSummary: jasmine.Spy;
  let fixture: ComponentFixture<AiUsageDetailComponent>;

  async function show(): Promise<HTMLElement> {
    getSummary = jasmine.createSpy('getSummary').and.returnValue(
      of({ data: { offers: [{ price: 12000 }], balance: { tokens: 0, next_expires_at: null }, topups: [] } }),
    );
    TestBed.configureTestingModule({
      imports: [AiUsageDetailComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AiUsageDetailService, useValue: { get: () => response } },
        { provide: AiTopupService, useValue: { getSummary } },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` } },
        {
          provide: AiUsageStatusService,
          useValue: {
            pool,
            canManagePlan,
            loaded: () => true,
            failed: () => false,
            refresh: () => Promise.resolve(),
          },
        },
      ],
    });
    fixture = TestBed.createComponent(AiUsageDetailComponent);
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => {
    canManagePlan.set(true);
    pool.set(aiPool(windows));
    response = of(detail());
  });

  it('quien administra el plan ve ventanas, en qué se fue, días, personas y recargar', async () => {
    const el = await show();
    expect(el.querySelectorAll('[data-window]').length).toBe(3);
    expect(el.textContent).toContain('19 de 50 mensajes');
    expect(Array.from(el.querySelectorAll('[data-kind]')).map((r) => r.getAttribute('data-kind'))).toEqual([
      'chat',
      'image',
      'voice',
      'other',
    ]);
    expect(el.textContent).toContain('Por persona');
    expect(el.textContent).toContain('Laura');
    expect(el.textContent).toContain('Procesos automáticos');
    expect(el.textContent).toContain('Desde $12000');
    expect(el.textContent).toContain('Recargar');
  });

  it('quien no administra el plan no ve precios, recargas ni personas, aunque el servidor las mande', async () => {
    canManagePlan.set(false);
    const el = await show();
    expect(el.querySelectorAll('[data-window]').length).toBe(3);
    expect(el.querySelectorAll('[data-kind]').length).toBe(4);
    expect(el.textContent).not.toContain('Por persona');
    expect(el.textContent).not.toContain('Laura');
    expect(el.textContent).not.toContain('Recargar');
    expect(el.textContent).not.toContain('$');
    expect(getSummary).not.toHaveBeenCalled();
  });

  it('en pausa, el mensaje que ofrece recargar solo lo ve quien administra el plan', async () => {
    const paused_message = 'Tu tienda alcanzó el tope de IA. Espera o compra una recarga en Suscripción.';
    pool.set(aiPool([aiWindow('window', 100, 'paused')], { level: 'paused', paused_message }));
    const el = await show();
    const notice = () => el.querySelector('[data-testid="ai-usage-detail-notice"]')!.textContent!.trim();
    expect(notice()).toBe(paused_message);

    canManagePlan.set(false);
    await fixture.whenStable();
    expect(notice()).toBe('La IA está en pausa hasta que se renueve.');
    expect(el.textContent).not.toContain('recarga');
  });

  it('con la recarga en uso, a quien no administra no se le habla de recargas', async () => {
    canManagePlan.set(false);
    pool.set(aiPool([aiWindow('window', 100, 'paused')], { level: 'paused', source: 'topup' }));
    const el = await show();
    expect(el.textContent).toContain('la IA sigue funcionando');
    expect(el.textContent).not.toContain('recarga');
  });

  it('si el detalle falla, cuánto queda sigue a la vista y se puede reintentar', async () => {
    response = throwError(() => new Error('404'));
    const el = await show();
    expect(el.querySelectorAll('[data-window]').length).toBe(3);
    expect(el.textContent).toContain('No pudimos cargar el detalle');
    response = of(detail());
    Array.from(el.querySelectorAll('button'))
      .find((b) => b.textContent!.includes('Reintentar'))!
      .click();
    await fixture.whenStable();
    expect(el.querySelectorAll('[data-kind]').length).toBe(4);
  });

  it('los días se leen con el teclado', async () => {
    const el = await show();
    const days = el.querySelector<HTMLElement>('[role="slider"]')!;
    const day = () => el.querySelector('[data-testid="ai-usage-day"]')!.textContent!.trim();
    expect(day()).toBe('28 dic. · 1 mensaje');
    days.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home' }));
    await fixture.whenStable();
    expect(day()).toBe('26 dic. · 17 mensajes');
    expect(days.getAttribute('aria-valuetext')).toBe('26 dic. · 17 mensajes');
  });

  it('sin IA en el plan lo dice y no ofrece recargar', async () => {
    pool.set(null);
    const el = await show();
    expect(el.textContent).toContain('Tu plan no incluye IA');
    expect(el.textContent).not.toContain('Recargar');
  });
});

describe('QUI-1476 · textos del detalle', () => {
  it('dice cuánto vale cada cosa en mensajes', () => {
    expect(messagesWorth(1.6)).toBe('1 mensaje y medio');
    expect(messagesWorth(1.75)).toBe('unos 2 mensajes');
    expect(messagesWorth(1)).toBe('1 mensaje');
    expect(messagesWorth(0.5)).toBe('medio mensaje');
    expect(messagesWorth(2.5)).toBe('unos 2 mensajes y medio');
    expect(messagesWorth(0.01)).toBe('mucho menos que un mensaje');
  });

  it('las filas llevan cantidad, equivalencia y «menos de 1 %»', () => {
    const { month, rates } = detail();
    const rows = usageRows(month.items, rates);
    expect(rows.map((r) => r.quantity)).toEqual(['62 mensajes', '6 creadas', '4 minutos', 'incluidas']);
    expect(rows[2].hint).toBe('cada minuto, 1 mensaje y medio');
    expect(rows[3].percentLabel).toBe('menos de 1 %');
  });

  it('un mes completo no amontona los números de los días', () => {
    const days = Array.from({ length: 31 }, (_, i) => ({
      date: `2026-12-${String(i + 1).padStart(2, '0')}`,
      tokens: i,
      messages: i,
    }));
    const bars = dayBars(days);
    expect(bars[30].showDay).toBeTrue();
    expect(bars.filter((b) => b.showDay).length).toBeLessThanOrEqual(12);
    expect(bars[0].height).toBe(0);
    expect(bars[30].height).toBe(100);
  });

  it('el precio es el de la recarga más barata, con uno o varios tamaños', () => {
    expect(lowestTopupPrice({ offers: [{ price: 25000 }, { price: 12000 }] })).toBe(12000);
    expect(lowestTopupPrice({ offer: { price: 15000 } })).toBe(15000);
    expect(lowestTopupPrice({ offers: [] })).toBeNull();
    expect(lowestTopupPrice(null)).toBeNull();
  });
});
