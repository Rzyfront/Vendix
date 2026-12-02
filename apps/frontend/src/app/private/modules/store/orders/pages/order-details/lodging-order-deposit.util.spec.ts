import {
  hasReceivedLodgingDeposit,
  isLodgingDepositEvent,
  isLodgingOrderClosed,
  lodgingDepositDate,
  lodgingDepositEventLabel,
  lodgingDepositPaymentLabel,
  onlyLodgingDepositSteps,
  singleReceivedDeposit,
} from './lodging-order-deposit.util';
import type { OrderEvent } from '../../interfaces/order.interface';

/**
 * QUI-1063 — anticipo de la reserva de hotel en el detalle de la orden y en
 * su historial. Helpers puros (sin TestBed) para que CI los corra.
 */
describe('QUI-1063 — lodging-order-deposit.util', () => {
  const formatAmount = (amount: unknown) => '$' + Number(amount);

  const depositStep = {
    id: 'lodging-deposit-10',
    event_type: 'lodging_deposit_received',
    amount: '100000.00',
    payload: {
      reservation_number: 'H-0026',
      method: 'cash',
      method_label: 'Efectivo',
      label: 'Anticipo recibido · Reserva H-0026',
    },
    created_at: '2026-11-28T10:00:00.000Z',
  } as unknown as OrderEvent;

  it('un solo anticipo recibido completado muestra su método y fecha; varios o ninguno no', () => {
    const cash = { id: 1, kind: 'received', status: 'completed', method_label: 'Efectivo' };
    const pending = { id: 2, kind: 'received', status: 'pending', method_label: 'Link Wompi' };
    const transfer = { id: 3, kind: 'received', status: 'completed', method_label: 'Transferencia' };

    expect(singleReceivedDeposit([cash, pending])).toBe(cash);
    expect(singleReceivedDeposit([cash, transfer])).toBeNull();
    expect(singleReceivedDeposit([pending])).toBeNull();
    expect(singleReceivedDeposit(undefined)).toBeNull();
  });

  it('paso del historial: «Anticipo recibido · Reserva H-0026 — monto · método»', () => {
    expect(isLodgingDepositEvent(depositStep)).toBeTrue();
    expect(isLodgingDepositEvent({ action: 'CREATE' })).toBeFalse();
    expect(lodgingDepositEventLabel(depositStep, formatAmount)).toBe(
      'Anticipo recibido · Reserva H-0026 — $100000 · Efectivo',
    );
    expect(
      lodgingDepositEventLabel(
        {
          event_type: 'lodging_deposit_retained',
          amount: '40000.00',
          payload: { label: 'Anticipo retenido por penalidad · Reserva H-0026', method_label: null },
        },
        formatAmount,
      ),
    ).toBe('Anticipo retenido por penalidad · Reserva H-0026 — $40000');
  });

  it('pago registrado al aplicar el anticipo: «Pago registrado (anticipo de la reserva H-0026) — $60000»', () => {
    expect(
      lodgingDepositPaymentLabel(
        {
          event_type: 'payment_registered',
          amount: '60000.00',
          payload: { lodging_deposit_applied: { reservation_number: 'H-0026' } },
        },
        formatAmount,
      ),
    ).toBe('Pago registrado (anticipo de la reserva H-0026) — $60000');
    // Un pago normal no se rotula como anticipo.
    expect(
      lodgingDepositPaymentLabel(
        { event_type: 'payment_registered', amount: '60000.00', payload: { method: 'cash' } },
        formatAmount,
      ),
    ).toBeNull();
    expect(
      lodgingDepositPaymentLabel(
        {
          event_type: 'payment_cancelled',
          amount: '60000.00',
          payload: { lodging_deposit_applied: { reservation_number: 'H-0026' } },
        },
        formatAmount,
      ),
    ).toBeNull();
  });

  it('la tarjeta destacada solo aparece si se recibió dinero', () => {
    expect(hasReceivedLodgingDeposit({ received: '100000.00' })).toBeTrue();
    expect(hasReceivedLodgingDeposit({ received: '0.00' })).toBeFalse();
    expect(hasReceivedLodgingDeposit(undefined)).toBeFalse();
  });

  it('orden cancelada o reembolsada: sin «Saldo pendiente tras anticipo»', () => {
    expect(isLodgingOrderClosed('cancelled')).toBeTrue();
    expect(isLodgingOrderClosed('refunded')).toBeTrue();
    expect(isLodgingOrderClosed('draft')).toBeFalse();
    expect(isLodgingOrderClosed(null)).toBeFalse();
  });

  it('fecha del anticipo en la zona horaria de la tienda; vacía si no hay', () => {
    expect(lodgingDepositDate('2026-12-01T03:00:00.000Z', 'America/Bogota')).toBe(
      '30/11/2026 22:00',
    );
    expect(lodgingDepositDate(null, 'America/Bogota')).toBe('');
    expect(lodgingDepositDate(undefined, 'America/Bogota')).toBe('');
  });

  it('historial legacy con solo pasos del anticipo conserva «Orden Creada»', () => {
    expect(onlyLodgingDepositSteps([depositStep])).toBeTrue();
    expect(onlyLodgingDepositSteps([depositStep, { action: 'CREATE' }])).toBeFalse();
    expect(onlyLodgingDepositSteps([])).toBeFalse();
  });
});
