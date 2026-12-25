import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import {
  cartItemToLineView,
  OrderLineItemComponent,
  type OrderLineItemView,
} from './order-line-item.component';

describe('cartItemToLineView — cantidad fija de servicios agendados (S14)', () => {
  const line = (product: Record<string, unknown>) =>
    cartItemToLineView({
      id: 1,
      product_id: 7,
      quantity: 1,
      unit_price: 850000,
      total_price: 850000,
      product: { id: 7, name: 'Plan', ...product },
    } as never);

  it('un servicio que requiere reserva queda con cantidad fija', () => {
    expect(line({ requires_booking: true }).fixedQuantity).toBeTrue();
  });

  it('un plan queda con cantidad fija', () => {
    expect(line({ is_plan: true }).fixedQuantity).toBeTrue();
  });

  it('un producto normal conserva el stepper', () => {
    expect(line({ requires_booking: false }).fixedQuantity).toBeFalse();
  });
});

describe('cartItemToLineView — adiciones (QUI-1277)', () => {
  it('lleva una entrada por adición para pintarlas debajo del producto', () => {
    const view = cartItemToLineView({
      id: 1,
      product_id: 100,
      quantity: 1,
      unit_price: 55000,
      total_price: 55000,
      options: {
        option_ids: [11, 12],
        labels: ['Ingredientes: Tocineta', 'Ingredientes: Maíz'],
        delta_unit: 10000,
      },
      product: { name: 'Pizza' },
    } as never);
    expect(view.addOns).toEqual(['Ingredientes: Tocineta', 'Ingredientes: Maíz']);
    expect(view.lineTotal).toBe(55000);
  });
});

describe('cartItemToLineView — precio del plan en el carrito (PR #1510 r4 P2-2)', () => {
  const line = (product: Record<string, unknown>) =>
    cartItemToLineView({
      id: 1,
      product_id: 7,
      product_variant_id: null,
      quantity: 1,
      unit_price: 850000,
      total_price: 850000,
      product: { id: 7, name: 'Plan', ...product },
    } as never);
  afterEach(() => sessionStorage.removeItem('pending_bookings'));

  it('un plan agendado dice que el precio para sus personas sale en el checkout', () => {
    sessionStorage.setItem(
      'pending_bookings',
      JSON.stringify({ '7:base': { pax_adults: 3, pax_children: 1 } }),
    );
    expect(line({ is_plan: true }).priceNote).toBe(
      'Precio para 4 personas en el checkout',
    );
  });

  it('un plan sin reserva pendiente avisa que el precio se calcula en el checkout', () => {
    expect(line({ is_plan: true }).priceNote).toBe(
      'El precio del plan se calcula en el checkout',
    );
  });

  it('un servicio normal muestra su total (sin nota)', () => {
    expect(
      line({ is_plan: false, requires_booking: true }).priceNote,
    ).toBeNull();
  });

  it('PR #1510 r5 P1-3: la variante por horas de un plan cobra su tarifa (sin nota de plan)', () => {
    const view = cartItemToLineView({
      id: 1,
      product_id: 7,
      product_variant_id: 3,
      quantity: 1,
      unit_price: 50000,
      total_price: 50000,
      product: { id: 7, name: 'Plan', is_plan: true },
      variant: {
        name: 'Por hora',
        sku: 'H',
        attributes: null,
        service_pricing_type: 'per_hour',
      },
    } as never);
    expect(view.priceNote).toBeNull();
  });
});

describe('OrderLineItemComponent — cita de un servicio agendado (S6)', () => {
  const render = async (view: Partial<OrderLineItemView>) => {
    TestBed.configureTestingModule({
      imports: [OrderLineItemComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: {
            currencyCode: signal('COP'),
            format: (v: number) => String(v),
            loadCurrency: () => undefined,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(OrderLineItemComponent);
    fixture.componentRef.setInput('item', {
      title: 'Playa de la Piscina y el Faro',
      unitPrice: 100000,
      quantity: 1,
      lineTotal: 100000,
      ...view,
    });
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  };

  it('muestra la fecha y el horario elegidos en la línea', async () => {
    const el = await render({
      schedule: 'jue 17 dic · 8:00 a. m. – 12:00 p. m.',
    });
    expect(
      el.querySelector('[data-testid="line-schedule"]')?.textContent,
    ).toContain('jue 17 dic · 8:00 a. m. – 12:00 p. m.');
  });

  it('pinta cada adición en su renglón (QUI-1277)', async () => {
    const el = await render({ addOns: ['Ingredientes: Tocineta', 'Ingredientes: Maíz'] });
    const rows = el.querySelectorAll('[data-testid="line-addons"] li');
    expect(Array.from(rows).map((r) => r.textContent?.trim())).toEqual([
      '+ Ingredientes: Tocineta',
      '+ Ingredientes: Maíz',
    ]);
  });

  it('una línea sin cita no muestra el bloque', async () => {
    const el = await render({});
    expect(el.querySelector('[data-testid="line-schedule"]')).toBeNull();
  });
});
