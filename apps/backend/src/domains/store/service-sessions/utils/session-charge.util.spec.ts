import { buildSessionCharge, isDepositApplication, paymentMethodLabel, type ChargePaymentSource } from './session-charge.util';

const opened = new Date('2026-12-05T20:00:00Z');
const cash = { display_name: null, system_payment_method: { display_name: 'Efectivo', type: 'cash' } };
const nequi = { display_name: 'Nequi', system_payment_method: { display_name: 'Transferencia', type: 'bank_transfer' } };

const payment = (overrides: Partial<ChargePaymentSource>): ChargePaymentSource => ({
  id: 1,
  order_id: 200,
  state: 'succeeded',
  amount: 0,
  withheld_amount: 0,
  paid_at: new Date('2026-12-05T21:00:00Z'),
  created_at: new Date('2026-12-05T21:00:00Z'),
  gateway_response: null,
  store_payment_method: cash,
  ...overrides,
});

describe('buildSessionCharge (QUI-1169)', () => {
  it('anticipo de $200.000 y consumos por $500.000: cobra $300.000 y muestra el anticipo con su método', () => {
    const charge = buildSessionCharge({
      openedAt: opened,
      totalCents: 50_000_000,
      owedCents: 30_000_000,
      payments: [payment({ id: 7, amount: 200000, paid_at: new Date('2026-12-04T15:00:00Z'), store_payment_method: nequi })],
      depositHeldCents: 0,
      depositMethods: [],
    });
    expect(charge).toMatchObject({ total: 500000, paid: 200000, deposit_held: 0, due: 300000, deposit_leftover: 0 });
    expect(charge.lines).toEqual([
      { payment_id: 7, order_id: 200, kind: 'deposit', label: 'Anticipo', method: 'Nequi', amount: 200000, paid_at: '2026-12-04T15:00:00.000Z', pending: false },
    ]);
  });

  it('el anticipo consumible aún en el libro cuenta como pagado y se descuenta del saldo', () => {
    const charge = buildSessionCharge({
      openedAt: opened,
      totalCents: 50_000_000,
      owedCents: 50_000_000,
      payments: [],
      depositHeldCents: 20_000_000,
      depositMethods: ['Efectivo'],
    });
    expect(charge).toMatchObject({ total: 500000, paid: 0, deposit_held: 200000, due: 300000, deposit_leftover: 0 });
    expect(charge.lines).toEqual([
      { payment_id: null, order_id: null, kind: 'deposit', label: 'Anticipo', method: 'Efectivo', amount: 200000, paid_at: null, pending: true },
    ]);
  });

  it('anticipo + abono parcial: saldo = consumos + alquiler − anticipo − pagos', () => {
    const charge = buildSessionCharge({
      openedAt: opened,
      totalCents: 60_000_000,
      owedCents: 35_000_000,
      payments: [
        payment({ id: 9, amount: 50000, paid_at: new Date('2026-12-05T22:00:00Z') }),
        payment({ id: 3, amount: 200000, paid_at: new Date('2026-12-04T15:00:00Z'), store_payment_method: nequi }),
      ],
      depositHeldCents: 0,
      depositMethods: [],
    });
    expect(charge).toMatchObject({ total: 600000, paid: 250000, due: 350000 });
    expect(charge.lines.map((line) => [line.label, line.method, line.amount])).toEqual([
      ['Anticipo', 'Nequi', 200000],
      ['Abono', 'Efectivo', 50000],
    ]);
  });

  it('el anticipo consumible ya aplicado a la cuenta se etiqueta con el método con que se recibió', () => {
    const charge = buildSessionCharge({
      openedAt: opened,
      totalCents: 50_000_000,
      owedCents: 0,
      payments: [payment({ id: 4, amount: 500000, store_payment_method: null, gateway_response: { service_deposit: { session_id: 30, source: 'deposit' } } })],
      depositHeldCents: 0,
      depositMethods: ['Efectivo', 'Nequi'],
    });
    expect(charge.lines[0]).toMatchObject({ kind: 'deposit', label: 'Anticipo', method: 'Efectivo, Nequi', amount: 500000 });
    expect(charge).toMatchObject({ paid: 500000, due: 0 });
  });

  it('el anticipo que cubre toda la cuenta deja saldo $0 y reporta el sobrante', () => {
    const charge = buildSessionCharge({ openedAt: opened, totalCents: 15_000_000, owedCents: 15_000_000, payments: [], depositHeldCents: 40_000_000, depositMethods: [] });
    expect(charge).toMatchObject({ due: 0, deposit_held: 400000, deposit_leftover: 250000 });
  });

  it('no regresión: sin anticipo ni pagos el saldo es lo que deben las órdenes', () => {
    const charge = buildSessionCharge({ openedAt: opened, totalCents: 50_000_000, owedCents: 50_000_000, payments: [], depositHeldCents: 0, depositMethods: [] });
    expect(charge).toEqual({ total: 500000, paid: 0, deposit_held: 0, due: 500000, deposit_leftover: 0, reservation_fee: 0, lines: [] });
  });

  it('ignora los pagos que no asentaron dinero (pendiente, fallido) y suma la retención sufrida', () => {
    const charge = buildSessionCharge({
      openedAt: opened,
      totalCents: 50_000_000,
      owedCents: 40_000_000,
      payments: [
        payment({ id: 1, amount: 90000, withheld_amount: 10000 }),
        payment({ id: 2, amount: 300000, state: 'pending' }),
        payment({ id: 3, amount: 300000, state: 'failed' }),
      ],
      depositHeldCents: 0,
      depositMethods: [],
    });
    expect(charge.lines).toHaveLength(1);
    expect(charge).toMatchObject({ paid: 100000, due: 400000 });
  });
});

describe('paymentMethodLabel / isDepositApplication', () => {
  it('usa el nombre de la tienda, luego el del sistema y luego el tipo', () => {
    expect(paymentMethodLabel({ store_payment_method: nequi })).toBe('Nequi');
    expect(paymentMethodLabel({ store_payment_method: cash })).toBe('Efectivo');
    expect(paymentMethodLabel({ store_payment_method: { display_name: null, system_payment_method: { display_name: null, type: 'card' } } })).toBe('Tarjeta');
    expect(paymentMethodLabel({ store_payment_method: null })).toBeNull();
  });

  it('reconoce el pago que creó la aplicación del anticipo', () => {
    expect(isDepositApplication({ gateway_response: { service_deposit: { source: 'deposit' } } })).toBe(true);
    expect(isDepositApplication({ gateway_response: { wompi: {} } })).toBe(false);
    expect(isDepositApplication({ gateway_response: null })).toBe(false);
  });
});

describe('buildSessionCharge con alquiler en otra orden (QUI-1169 r1 P2-2)', () => {
  const base = {
    openedAt: opened,
    totalCents: 40_000_000,
    // consumo pendiente $100.000 + alquiler pendiente $300.000
    owedCents: 40_000_000,
    depositCoverableCents: 10_000_000,
    payments: [],
    depositHeldCents: 20_000_000,
    depositMethods: ['Efectivo'],
  };

  it('consumo $100.000, alquiler $300.000, anticipo $200.000: el saldo real es $300.000 y sobran $100.000', () => {
    const charge = buildSessionCharge(base);
    expect(charge).toMatchObject({ total: 400000, deposit_held: 200000, due: 300000, deposit_leftover: 100000, reservation_fee: 0 });
  });

  it('con consumo mínimo el sobrante sale como «Gastos de reserva», ya pagado por el anticipo', () => {
    const charge = buildSessionCharge({ ...base, reservationFeeCents: 10_000_000 });
    expect(charge).toMatchObject({ total: 500000, due: 300000, deposit_leftover: 0, reservation_fee: 100000 });
  });

  it('no regresión: sin orden de alquiler aparte el anticipo cubre todo lo pendiente', () => {
    const charge = buildSessionCharge({ ...base, totalCents: 50_000_000, owedCents: 50_000_000, depositCoverableCents: undefined });
    expect(charge).toMatchObject({ due: 300000, deposit_leftover: 0, reservation_fee: 0 });
  });
});
