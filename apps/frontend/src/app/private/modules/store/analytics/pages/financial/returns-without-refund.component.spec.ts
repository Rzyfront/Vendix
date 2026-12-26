import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { AnalyticsService } from '../../services/analytics.service';
import { ReturnsWithoutRefundComponent } from './returns-without-refund.component';

const ROW = {
  id: 5, created_at: '2026-12-25T15:00:00.000Z', order_id: 3, order_number: 'V-3',
  product_name: 'Vaso', quantity: 2, decision: 'replace', replacement_status: 'delivered',
  reason: 'Llegó roto', store_cost: 40, decided_by: 'Ana Ríos',
};

describe('Devoluciones sin devolver dinero (QUI-1402)', () => {
  async function open(answer: unknown) {
    const list = jasmine.createSpy('list').and.returnValue(answer);
    TestBed.configureTestingModule({
      imports: [ReturnsWithoutRefundComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AnalyticsService, useValue: { getReturnsWithoutRefundList: list } },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
        {
          provide: CurrencyFormatService,
          useValue: {
            format: (value: number) => `$${value}`, currentCurrency: signal(null),
            resolution: signal('ready'), loadCurrency: () => undefined,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(ReturnsWithoutRefundComponent);
    fixture.componentRef.setInput('dateRange', { start_date: '2026-12-01', end_date: '2026-12-25' });
    await fixture.whenStable();
    expect(list).not.toHaveBeenCalled();
    fixture.componentRef.setInput('summary', { replaced_units: 2, pending_units: 0, customer_units: 0, store_cost: 40 });
    await fixture.whenStable();
    return { list, fixture, text: (fixture.nativeElement as HTMLElement).textContent ?? '' };
  }

  it('muestra cuánto asumió la tienda y cada devolución con su decisión, motivo y quién', async () => {
    const { list, text } = await open(of({ data: [ROW], meta: { total: 1 } }));
    expect(list).toHaveBeenCalledTimes(1);
    for (const part of ['Asumió la tienda', '$40', 'Vaso', 'Repuesto', 'V-3']) expect(text).toContain(part);
  });

  it('no aparece si en el período no hubo', async () => {
    const { text } = await open(of({ data: [], meta: { total: 0 } }));
    expect(text.trim()).toBe('');
  });

  it('si falla lo dice en vez de mostrar cero', async () => {
    const { text } = await open(throwError(() => new Error('x')));
    expect(text).toContain('No se pudo cargar el detalle');
  });
});
