import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { IconComponent, ToastService } from '../../../../../../shared/components';
import type { ProductionList } from '../../interfaces/scheduled-order.interface';
import { ScheduledOrdersApiService } from '../../services/scheduled-orders-api.service';
import { ProductionListPageComponent } from './production-list-page.component';

/**
 * Regla de producto: en la lista de producción de pedidos programados la nota
 * de la orden y la de cada producto se ven siempre.
 */
describe('ProductionListPageComponent — notas siempre visibles', () => {
  const list = (order_notes: string | null): ProductionList => ({
    date: '2026-11-11',
    ingredients: [],
    slots: [
      {
        start: '2026-11-11T15:00:00.000Z',
        end: '2026-11-11T17:00:00.000Z',
        local_start: '10:00',
        local_end: '12:00',
        orders: [
          {
            schedule_id: 1,
            order_id: 50,
            order_number: 'ORD-50',
            status: 'scheduled',
            customer_name: 'Valentina Ríos',
            order_notes,
            items: [
              {
                product_name: 'Torta mediana',
                quantity: 1,
                notes: 'Dedicatoria: Feliz cumpleaños, Sofía',
                options: [],
              },
            ],
          },
        ],
      },
    ],
  });

  function render(data: ProductionList): HTMLElement {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: ScheduledOrdersApiService, useValue: { getProductionList: () => of(data) } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        { provide: ToastService, useValue: { error: () => undefined } },
        { provide: AuthFacade, useValue: { storeIndustries: () => ['restaurant'] } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
      ],
    });
    TestBed.overrideComponent(ProductionListPageComponent, {
      set: { imports: [IconComponent], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(ProductionListPageComponent);
    fixture.detectChanges();
    TestBed.flushEffects();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('pinta la nota de la orden y la nota del producto cuando existen', () => {
    const el = render(list('  Entregar en portería, sin velas  '));
    const note = el.querySelector('[data-testid="pl-order-note"]');
    expect(note?.textContent).toContain('Nota de la orden:');
    expect(note?.textContent).toContain('Entregar en portería, sin velas');
    expect(el.textContent).toContain('Dedicatoria: Feliz cumpleaños, Sofía');
  });

  it('sin nota de la orden no deja un bloque vacío', () => {
    const el = render(list(null));
    expect(el.textContent).toContain('ORD-50');
    expect(el.querySelector('[data-testid="pl-order-note"]')).toBeNull();
  });
});
