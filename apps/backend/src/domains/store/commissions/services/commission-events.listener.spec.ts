import { CommissionEventsListener } from './commission-events.listener';

describe('Comisión de un recaudo de ruta (QUI-1376)', () => {
  const pay = async (amount: number, source_type?: string) => {
    const calculator = { calculateForPayment: jest.fn().mockResolvedValue(null) };
    const listener = new CommissionEventsListener(calculator as any, { emit: jest.fn() } as any);
    await listener.handlePaymentReceived({
      payment_id: 7, store_id: 1, organization_id: 1, amount, payment_method: 'cash', source_type,
    });
    return calculator.calculateForPayment.mock.calls.length;
  };

  it('una parada saldada solo con retención no genera comisión', async () => {
    expect(await pay(0, 'dispatch_route')).toBe(0);
    expect(await pay(500, 'dispatch_route')).toBe(1);
  });

  it('los demás cobros siguen igual, también los de $0', async () => {
    expect(await pay(0)).toBe(1);
  });
});
