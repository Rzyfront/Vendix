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
