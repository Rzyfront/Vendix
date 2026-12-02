import { cartItemToLineView } from './order-line-item.component';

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
    sessionStorage.setItem('pending_bookings', JSON.stringify({ '7:base': { pax_adults: 3, pax_children: 1 } }));
    expect(line({ is_plan: true }).priceNote).toBe('Precio para 4 personas en el checkout');
  });

  it('un plan sin reserva pendiente avisa que el precio se calcula en el checkout', () => {
    expect(line({ is_plan: true }).priceNote).toBe('El precio del plan se calcula en el checkout');
  });

  it('un servicio normal muestra su total (sin nota)', () => {
    expect(line({ is_plan: false, requires_booking: true }).priceNote).toBeNull();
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
      variant: { name: 'Por hora', sku: 'H', attributes: null, service_pricing_type: 'per_hour' },
    } as never);
    expect(view.priceNote).toBeNull();
  });
});
