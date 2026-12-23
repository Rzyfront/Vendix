/**
 * Non-fiscal POS sale ticket: a NIT customer keeps its business name only in
 * `users.legal_name` (`JuridicaNameRule`), so the ticket must print it instead
 * of falling back to "Cliente".
 */
import { PosSaleTicketDataProvider } from '../pos-sale-ticket.provider';

function baseOrder(users: any): any {
  return {
    id: 1,
    order_number: 'POS-1',
    status: 'finished',
    discount_amount: 0,
    tax_amount: 0,
    shipping_cost: 0,
    grand_total: 10000,
    subtotal_amount: 10000,
    created_at: new Date('2026-09-24T10:00:00Z'),
    users,
    table_sessions: [],
    order_items: [],
    payments: [],
    stores: {
      id: 1,
      name: 'Tienda Demo',
      addresses: [],
      store_settings: { settings: {} },
      organizations: {
        id: 1,
        fiscal_scope: 'STORE',
        tax_id: '900123456',
        legal_name: 'Org Demo S.A.S.',
        addresses: [],
        organization_settings: { settings: {} },
      },
    },
  };
}

describe('pos-sale-ticket: customer name', () => {
  const provider = new PosSaleTicketDataProvider({} as any);
  const map = (order: any) =>
    (provider as any).mapOrderToStandardModel(order) as any;

  it('prints the legal_name of a NIT customer', () => {
    const out = map(
      baseOrder({
        id: 9,
        first_name: null,
        last_name: null,
        legal_name: 'Distribuciones El Cedro S.A.S.',
        document_number: '900123456',
        addresses: [],
      }),
    );
    expect(out.customer.name).toBe('Distribuciones El Cedro S.A.S.');
    expect(out.customer.tax_id).toBe('900123456');
  });

  it('keeps first + last name for a natural person', () => {
    const out = map(
      baseOrder({
        id: 9,
        first_name: 'Ana',
        last_name: 'Ruiz',
        legal_name: null,
        document_number: '123',
        addresses: [],
      }),
    );
    expect(out.customer.name).toBe('Ana Ruiz');
  });
});

describe('pos-sale-ticket: vendedor y cajero (QUI-1284)', () => {
  const provider = new PosSaleTicketDataProvider({} as any);
  const map = (order: any) =>
    (provider as any).mapOrderToStandardModel(order) as any;
  const ana = { id: 2, first_name: 'Ana', last_name: 'Ruiz' };
  const juan = { id: 3, first_name: 'Juan', last_name: 'Pérez' };
  const withPeople = (settings: any, collected_by: any) => {
    const order = baseOrder({ id: 9, first_name: 'C', last_name: 'D', addresses: [] });
    order.users_orders_seller = ana;
    order.users_orders_created_by = ana;
    order.channel = 'pos';
    order.payments = [{ state: 'succeeded', collected_by, cash_register_movements: [] }];
    order.stores.store_settings = { settings };
    return order;
  };

  it('Juan cobra, vendedora Ana: cajero Juan y vendedor Ana', () => {
    const out = map(withPeople({ pos: { seller_code_enabled: true } }, juan));
    expect(out.document.cashier_name).toBe('Juan Pérez');
    expect(out.document.seller_name).toBe('Ana Ruiz');
  });

  it('orden que creó un cliente en línea: el tiquete no lo imprime como vendedor', () => {
    const order = withPeople({ pos: { seller_code_enabled: true } }, juan);
    order.users_orders_seller = null;
    order.users_orders_created_by = { ...ana, user_roles: [{ roles: { name: 'customer' } }] };
    expect(map(order).document.seller_name).toBeUndefined();
  });

  it('función apagada: el tiquete no gana cajero (como hoy)', () => {
    const out = map(withPeople({}, juan));
    expect(out.document.cashier_name).toBeUndefined();
  });

  it('función encendida y pago sin cobrador: sin cajero', () => {
    const out = map(withPeople({ pos: { seller_code_enabled: true } }, null));
    expect(out.document.cashier_name).toBeUndefined();
  });
});
