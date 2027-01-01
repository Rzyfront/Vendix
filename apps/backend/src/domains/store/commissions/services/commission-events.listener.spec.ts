import { CommissionEventsListener } from './commission-events.listener';

describe('Comisión de un pago recibido (QUI-1376, QUI-1528)', () => {
  const pay = async (amount: number, extra: { source_type?: string; received_amount?: number } = {}) => {
    const calculator = { calculateForPayment: jest.fn().mockResolvedValue(null) };
    const listener = new CommissionEventsListener(calculator as any, { emit: jest.fn() } as any);
    await listener.handlePaymentReceived({
      payment_id: 7, store_id: 1, organization_id: 1, amount, payment_method: 'cash', ...extra,
    });
    return calculator.calculateForPayment.mock.calls.length;
  };

  it('una parada saldada solo con retención no genera comisión', async () => {
    expect(await pay(0, { source_type: 'dispatch_route' })).toBe(0);
    expect(await pay(500, { source_type: 'dispatch_route' })).toBe(1);
  });

  it('una venta que el cupón deja en $0 no genera comisión; un cobro con valor sí', async () => {
    expect(await pay(0)).toBe(0);
    expect(await pay(8000)).toBe(1);
  });

  it('si entró dinero, aunque no se contabilice en la venta, la comisión sigue igual', async () => {
    expect(await pay(0, { received_amount: 5000 })).toBe(1);
  });
});
