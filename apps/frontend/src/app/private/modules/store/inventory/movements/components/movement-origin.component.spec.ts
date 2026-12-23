import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { MovementOrder, MovementOrigin } from '../../interfaces';
import { MovementOriginComponent } from './movement-origin.component';

const order = (over: Partial<MovementOrder> = {}): MovementOrder => ({
  id: 12,
  order_number: 'POS-12',
  can_open: true,
  created_at: '2026-12-22T20:15:00.000Z',
  state: 'finished',
  channel: 'pos',
  customer_name: 'Luz Mar',
  grand_total: 30000,
  pending_balance: 0,
  table: { name: 'Mesa 4', zone: 'Terraza', session_id: 77 },
  station: null,
  attended_by: { role: 'waiter', name: 'Ana Paz' },
  item: {
    product_name: 'Pizza',
    variant: 'Grande',
    quantity: 2,
    notes: 'sin cebolla',
    kitchen_status: 'delivered',
    delivered_at: '2026-12-22T20:30:00.000Z',
    delivered_by: 'Beto Gil',
    cancelled_at: null,
    cancelled_by: null,
    cancellation_reason: null,
  },
  ...over,
});

describe('MovementOriginComponent (QUI-1367)', () => {
  let fixture: ComponentFixture<MovementOriginComponent>;

  const render = (over: Partial<MovementOrigin>): HTMLElement => {
    fixture.componentRef.setInput('origin', {
      type_label: 'Venta',
      reason_label: 'Venta',
      order_number: null,
      ...over,
    });
    fixture.detectChanges();
    return fixture.nativeElement;
  };
  const href = (el: HTMLElement, id: string) =>
    el.querySelector(`[data-testid="${id}"]`)?.getAttribute('href') ?? null;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [MovementOriginComponent],
      providers: [
        provideRouter([]),
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(MovementOriginComponent);
  });

  it('muestra la orden completa y abre la orden y la mesa', () => {
    const el = render({ order: order() });
    for (const text of ['POS-12', 'Finalizada', '22/12/2026 15:15', 'Luz Mar', '$30000', 'Mesa 4', 'Terraza', 'Mesero', 'Ana Paz', '2 × Pizza', 'Grande', 'sin cebolla', 'Entregó Beto Gil']) {
      expect(el.textContent).toContain(text);
    }
    expect(el.textContent).not.toContain('Estación');
    expect(href(el, 'movement-open-order')).toBe('/admin/orders/12');
    expect(href(el, 'movement-open-table')).toBe('/admin/restaurant-ops/tables/session/77');
  });

  it('mesa cerrada: sin enlace a la mesa; sin mesa: muestra la estación', () => {
    let el = render({
      order: order({ table: { name: 'Mesa 4', zone: null, session_id: null } }),
    });
    expect(href(el, 'movement-open-table')).toBeNull();
    expect(el.textContent).not.toContain('Zona');

    el = render({ order: order({ table: null, station: 'Silla 1' }) });
    expect(el.textContent).toContain('Silla 1');
    expect(el.textContent).not.toContain('Mesa');
  });

  it('sin permiso: solo el número, sin enlaces ni datos', () => {
    const el = render({ order: { order_number: 'POS-12', can_open: false } });
    expect(el.textContent).toContain('POS-12');
    expect(el.textContent).not.toContain('Total');
    expect(el.querySelector('a')).toBeNull();
  });

  it('otro documento: su nombre y enlace, o solo el nombre sin permiso', () => {
    const doc = { type: 'transfer' as const, id: 9, number: 'TRF-9', can_open: true };
    let el = render({ document: doc });
    expect(el.textContent).toContain('Traslado');
    expect(href(el, 'movement-open-document')).toBe('/admin/inventory/transfers?transferId=9');

    el = render({ document: { ...doc, can_open: false } });
    expect(el.textContent).toContain('TRF-9');
    expect(el.querySelector('a')).toBeNull();
  });
});
