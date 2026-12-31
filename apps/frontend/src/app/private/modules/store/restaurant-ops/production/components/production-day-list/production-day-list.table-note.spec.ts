import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import {
  DialogService,
  IconComponent,
  TableNotePillComponent,
  ToastService,
} from '../../../../../../../shared/components';
import type { ProductionDayCard, ProductionDayResponse } from '../../interfaces';
import {
  ProductionOrdersService,
  ProductionSessionService,
  ProductionSseService,
} from '../../services';
import { ProductionDayListComponent } from './production-day-list.component';

/**
 * QUI-898 + decisión 2026-12-04: la nota informal de la mesa se ve en la
 * tarjeta del día de Producción como píldora corta con tooltip.
 */
describe('ProductionDayListComponent — nota informal de la mesa', () => {
  const card = (table_note: string | null): ProductionDayCard =>
    ({
      key: 'sale-77',
      kind: 'sale',
      order_id: 77,
      sale_order_number: 'ECO-77',
      customer_name: 'Mesa 4',
      table_note,
      due_at: '2026-03-10T17:00:00Z',
      status: 'waiting',
      carried_over: false,
      production_orders: [],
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
      set: { imports: [IconComponent, TableNotePillComponent], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(ProductionDayListComponent);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('pinta la píldora con la nota de la mesa en la tarjeta', () => {
    const el = render(card('Cumpleaños: vela en el postre'));
    const pill = el.querySelector('[data-testid="table-note-pill"]');
    expect(pill?.textContent).toContain('Mesa: Cumpleaños: vela en el…');
    expect(pill?.getAttribute('aria-label')).toBe('Nota de la mesa: Cumpleaños: vela en el postre');
  });

  it('sin nota no hay píldora', () => {
    const el = render(card(null));
    expect(el.textContent).toContain('ECO-77');
    expect(el.querySelector('[data-testid="table-note-pill"]')).toBeNull();
  });
});
