import { DispatchSettlementListener } from './dispatch-settlement.listener';

/**
 * QUI-1376 — el servidor se reinició mientras se anotaba el costo del
 * transportador: al retomarlo se completa lo que faltó, sin pagar dos veces.
 */
describe('DispatchSettlementListener — costo del transportador retomado', () => {
  const event = {
    route_id: 7,
    route_number: 'PLN-7',
    store_id: 1,
    organization_id: 2,
    transporter_supplier_id: 30,
    gross_cost: 50_000,
    settlement_type: 'per_route' as const,
    user_id: 9,
  };

  function build(existing: { id: number; status: string; paid_amount: number } | null) {
    const prisma = {
      accounts_payable: { findFirst: jest.fn().mockResolvedValue(existing) },
      suppliers: { findFirst: jest.fn().mockResolvedValue({ id: 30, name: 'Transportes' }) },
    };
    const payable = {
      createFromEvent: jest.fn().mockResolvedValue({ id: 80 }),
      registerPayment: jest.fn().mockResolvedValue({}),
    };
    const entries = { onDispatchRouteSettlement: jest.fn().mockResolvedValue({}) };
    return {
      payable,
      entries,
      listener: new DispatchSettlementListener(prisma as any, payable as any, entries as any),
    };
  }

  it('la primera vez crea la cuenta, la paga y la contabiliza', async () => {
    const { listener, payable, entries } = build(null);
    await listener.handle(event);
    expect(payable.createFromEvent).toHaveBeenCalledTimes(1);
    expect(payable.registerPayment).toHaveBeenCalledTimes(1);
    expect(entries.onDispatchRouteSettlement).toHaveBeenCalledTimes(1);
  });

  it('retomada con la cuenta creada y sin pagar: la paga y la contabiliza', async () => {
    const { listener, payable, entries } = build({ id: 80, status: 'open', paid_amount: 0 });
    await listener.handle({ ...event, replayed: true });
    expect(payable.createFromEvent).not.toHaveBeenCalled();
    expect(payable.registerPayment).toHaveBeenCalledWith(
      80, expect.objectContaining({ amount: 50_000 }), 9,
    );
    expect(entries.onDispatchRouteSettlement).toHaveBeenCalledTimes(1);
  });

  it('retomada con la cuenta ya pagada: no paga otra vez', async () => {
    const { listener, payable, entries } = build({ id: 80, status: 'paid', paid_amount: 50_000 });
    await listener.handle({ ...event, replayed: true });
    expect(payable.createFromEvent).not.toHaveBeenCalled();
    expect(payable.registerPayment).not.toHaveBeenCalled();
    // El asiento se reconoce por la ruta: repetirlo no crea otro.
    expect(entries.onDispatchRouteSettlement).toHaveBeenCalledTimes(1);
  });
});
