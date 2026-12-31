import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { DialogService, IconComponent, ToastService } from '../../../../../../../shared/components';
import type { ProductionDayCard, ProductionDayResponse } from '../../interfaces';
import {
  ProductionOrdersService,
  ProductionSessionService,
  ProductionSseService,
} from '../../services';
import { ProductionDayListComponent } from './production-day-list.component';

/**
 * Regla de producto: la nota de la orden de venta se ve SIEMPRE en la tarjeta
 * del día de Producción/Planta, venga de POS, e-commerce, mesa o agenda.
 */
describe('ProductionDayListComponent — notas siempre visibles', () => {
  const card = (
    order_notes: string | null,
    production_orders: unknown[] = [],
  ): ProductionDayCard =>
    ({
      key: 'sale-77',
      kind: 'sale',
      order_id: 77,
      sale_order_number: 'ECO-77',
      customer_name: 'Ana Ruiz',
      order_notes,
      due_at: '2026-03-10T17:00:00Z',
      status: 'waiting',
      carried_over: false,
      production_orders,
    }) as unknown as ProductionDayCard;

  function render(c: ProductionDayCard): HTMLElement {
    const day: ProductionDayResponse = {
      date: '2026-03-10',
      timezone: 'America/Bogota',
      cards: [c],
      summary: { waiting: 1, in_progress: 0, completed: 0 },
      next_cursor: null,
    };
    const queryParamMap = convertToParamMap({ date: '2026-03-10' });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { data: {}, queryParamMap }, queryParamMap: of(queryParamMap) },
        },
        { provide: ProductionOrdersService, useValue: { getDay: () => of(day) } },
        {
          provide: ProductionSessionService,
          useValue: {
            useSite: () => undefined,
            canProduce: () => true,
            loaded: () => true,
            plants: () => [],
          },
        },
        {
          provide: ProductionSseService,
          useValue: { canStream: () => false, listen: () => undefined },
        },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        { provide: ToastService, useValue: {} },
        { provide: DialogService, useValue: {} },
      ],
    });
    // Only the card markup matters: heavy children render as inert elements.
    TestBed.overrideComponent(ProductionDayListComponent, {
      set: { imports: [IconComponent], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(ProductionDayListComponent);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('pinta la nota de la orden en la tarjeta cuando existe', () => {
    const el = render(card('  Sin azúcar, cliente diabético  '));
    const note = el.querySelector('[data-testid="day-card-order-note"]');
    expect(note?.textContent).toContain('Nota de la orden:');
    expect(note?.textContent).toContain('Sin azúcar, cliente diabético');
  });

  it('sin nota no deja un bloque vacío', () => {
    const el = render(card(null));
    expect(el.textContent).toContain('ECO-77');
    expect(el.querySelector('[data-testid="day-card-order-note"]')).toBeNull();
  });

  // Hotfix G — la nota de cada línea de la venta llega a la tarjeta del día
  // (antes solo se veía al abrir el detalle) y no se sale de la tarjeta.
  describe('notas de las líneas (hotfix G)', () => {
    const LONG = 'https://example.com/pedido/' + 'x'.repeat(240);
    const MULTI = 'Sin azúcar\nVelas aparte';
    const po = (item_notes?: string[]) => ({
      id: 5,
      order_number: 'OP-5',
      status: 'draft',
      source: 'order',
      product_id: 50,
      product_name: 'Torta',
      planned_qty: 1,
      produced_qty: null,
      started_at: null,
      produced_at: null,
      due_date: '2026-03-10T17:00:00Z',
      created_at: '2026-03-09T17:00:00Z',
      estimated_minutes: null,
      effective_estimated_minutes: null,
      item_notes,
    });

    it('pinta cada nota de línea, conserva los saltos y parte textos sin espacios dentro de la tarjeta', () => {
      const el = render(card(null, [po([MULTI, LONG])]));
      el.style.display = 'block';
      el.style.width = '300px';
      const notes = Array.from(
        el.querySelectorAll('[data-testid="day-card-item-note"]'),
      ) as HTMLElement[];
      expect(notes.length).toBe(2);
      expect(notes[0].textContent).toContain(MULTI);
      expect(notes[1].textContent).toContain(LONG);
      expect(getComputedStyle(notes[0]).whiteSpace).toBe('pre-line');
      const host = el.getBoundingClientRect();
      for (const n of notes) {
        expect(n.getBoundingClientRect().right).toBeLessThanOrEqual(host.right + 1);
      }
    });

    it('sin notas de línea (o respuesta vieja sin el campo) no pinta nada', () => {
      const el = render(card(null, [po(undefined)]));
      expect(el.textContent).toContain('OP-5');
      expect(el.querySelector('[data-testid="day-card-item-note"]')).toBeNull();
    });
  });
});
