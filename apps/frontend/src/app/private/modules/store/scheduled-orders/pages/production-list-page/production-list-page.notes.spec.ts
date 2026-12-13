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

  it('QUI-1152: limpia el marcador [BOOKING:{...}] de la nota del producto sin ocultar el texto humano', () => {
    const data = list(null);
    data.slots[0].orders[0].items = [
      {
        product_name: 'Tour en lancha',
        quantity: 1,
        notes: 'Llevar bloqueador [BOOKING:{"booking_id":7,"notes":"a}]b"}]',
        options: [],
      },
      {
        product_name: 'Tour sin nota',
        quantity: 1,
        notes: '[BOOKING:{"booking_id":8}]',
        options: [],
      },
    ];
    const el = render(data);
    expect(el.textContent).toContain('Nota: Llevar bloqueador');
    expect(el.textContent).not.toContain('[BOOKING:');
    expect(el.textContent).not.toContain('booking_id');
    expect(el.querySelectorAll('.pl-note').length).toBe(1);
  });

  // Hotfix G — notas largas, sin espacios o con saltos dentro de la lista.
  it('formato (hotfix G): nota de la orden y del producto sin espacios contenidas, con saltos', () => {
    const LONG = 'https://example.com/pedido/' + 'x'.repeat(260);
    const MULTI = 'Dedicatoria: Feliz día\nVelas: 2';
    const data = list(LONG);
    data.slots[0].orders[0].items[0].notes = `${MULTI}\n${LONG}`;
    const el = render(data);
    el.style.display = 'block';
    el.style.width = '280px';

    const orderBlock = el.querySelector('[data-testid="pl-order-note"]')!;
    const orderText = orderBlock.querySelector('.vx-note-text') as HTMLElement;
    expect(orderText.textContent).toContain(LONG);
    expect(orderText.getBoundingClientRect().right).toBeLessThanOrEqual(
      orderBlock.getBoundingClientRect().right + 1,
    );

    const itemNote = el.querySelector('.pl-note') as HTMLElement;
    expect(itemNote.textContent).toContain(MULTI);
    expect(getComputedStyle(itemNote).whiteSpace).toBe('pre-line');
    expect(itemNote.getBoundingClientRect().right).toBeLessThanOrEqual(
      el.getBoundingClientRect().right + 1,
    );
  });
});
