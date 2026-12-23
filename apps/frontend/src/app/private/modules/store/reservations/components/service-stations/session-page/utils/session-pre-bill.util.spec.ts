import { buildSessionPreBill, heldDepositApplicable, sessionPaidLines } from './session-pre-bill.util';
import type { SessionCharge } from '../../service-stations.service';

describe('session-pre-bill.util (QUI-1169)', () => {
  const charge: SessionCharge = {
    total: 500000,
    paid: 200000,
    deposit_held: 0,
    due: 300000,
    deposit_leftover: 0,
    lines: [
      { payment_id: 7, order_id: 200, kind: 'deposit', label: 'Anticipo', method: 'Nequi', amount: 200000, paid_at: '2026-12-04T15:00:00.000Z', pending: false },
      { payment_id: 9, order_id: 300, kind: 'payment', label: 'Abono', method: 'Efectivo', amount: 40000, paid_at: null, pending: false },
      { payment_id: null, order_id: null, kind: 'deposit', label: 'Anticipo', method: 'Efectivo', amount: 10000, paid_at: null, pending: true },
    ],
  };
  const order = {
    grand_total: 500000,
    tax_amount: 0,
    order_items: [
      { product_name: 'Botella', quantity: 2, total_price: 400000, final_unit_price: 200000 },
      { product_name: 'Cancelado', quantity: 1, total_price: 9000, cancelled_at: '2026-12-05T20:00:00Z' },
      { product_name: 'Hielo', quantity: 1, total_price: 100000 },
    ],
  };

  it('el modal de cobro muestra solo lo pagado en la orden que se cobra, con su método', () => {
    expect(sessionPaidLines(charge, 200)).toEqual([{ label: 'Anticipo', method: 'Nequi', amount: 200000 }]);
    expect(sessionPaidLines(charge, 300)).toEqual([{ label: 'Abono', method: 'Efectivo', amount: 40000 }]);
    expect(sessionPaidLines(null, 200)).toEqual([]);
  });

  it('anticipo de $200.000 y consumos por $500.000: la precuenta lista los consumos, el anticipo y el saldo de $300.000', () => {
    const doc = buildSessionPreBill({ order, rental: null, charge, customerName: 'Ana', fallbackDue: 999 });
    expect(doc.lines).toEqual([
      { qty: 2, name: 'Botella', total: 400000 },
      { qty: 1, name: 'Hielo', total: 100000 },
    ]);
    expect(doc.total).toBe(500000);
    expect(doc.due).toBe(300000);
    expect(doc.payments).toEqual([
      { label: 'Anticipo', method: 'Nequi', amount: 200000 },
      { label: 'Abono', method: 'Efectivo', amount: 40000 },
      { label: 'Anticipo', method: 'Efectivo', amount: 10000 },
    ]);
  });

  it('QUI-1362: la propina que la cuenta ya trae sale aparte y las cifras cuadran', () => {
    const doc = buildSessionPreBill({
      order: { ...order, grand_total: 510000, tip_amount: '10000.00' }, rental: null, charge: null, customerName: null, fallbackDue: 510000,
    });
    expect([doc.subtotal, doc.taxAmount, doc.tip, doc.total]).toEqual([500000, 0, 10000, 510000]);
  });

  it('el alquiler en orden aparte entra como línea; sin resumen usa el saldo de la cuenta', () => {
    const doc = buildSessionPreBill({
      order: { grand_total: 100000, order_items: [] },
      rental: { order_id: 300, total: 80000, paid: 0, remaining: 80000 },
      charge: null,
      customerName: null,
      fallbackDue: 180000,
    });
    expect(doc.lines).toEqual([{ qty: 1, name: 'Alquiler', total: 80000 }]);
    expect(doc.total).toBe(180000);
    expect(doc.due).toBe(180000);
    expect(doc.payments).toEqual([]);
  });

  describe('r1: anticipo retenido sin aplicar al abrir «Cobrar»', () => {
    const held: SessionCharge = {
      total: 500000,
      paid: 0,
      deposit_held: 200000,
      due: 300000,
      deposit_leftover: 0,
      lines: [{ payment_id: null, order_id: null, kind: 'deposit', label: 'Anticipo', method: 'Efectivo', amount: 200000, paid_at: null, pending: true }],
    };

    it('anticipo de $200.000 sobre una cuenta de $500.000: descuenta $200.000 y lo lista en «Ya pagado»', () => {
      expect(heldDepositApplicable(held, 500000)).toBe(200000);
      expect(sessionPaidLines(held, 200, 200000)).toEqual([{ label: 'Anticipo', method: 'Efectivo', amount: 200000 }]);
    });

    it('si el anticipo cubre todo lo consumido el saldo queda en 0 (descuenta solo lo consumido)', () => {
      expect(heldDepositApplicable(held, 100000)).toBe(100000);
      expect(heldDepositApplicable(held, 0)).toBe(0);
    });

    it('no regresión: sin anticipo retenido el modal no cambia', () => {
      expect(heldDepositApplicable(charge, 300000)).toBe(0);
      expect(heldDepositApplicable(null, 300000)).toBe(0);
      expect(sessionPaidLines(charge, 200)).toEqual([{ label: 'Anticipo', method: 'Nequi', amount: 200000 }]);
    });

    it('consumo $100.000, alquiler $300.000, anticipo $200.000 con consumo mínimo: precuenta con «Gastos de reserva» y saldo $300.000', () => {
      const doc = buildSessionPreBill({
        order: { grand_total: 100000, order_items: [{ product_name: 'Botella', quantity: 1, total_price: 100000 }] },
        rental: { order_id: 300, total: 300000, paid: 0, remaining: 300000 },
        charge: { ...held, total: 500000, due: 300000, reservation_fee: 100000 },
        customerName: null,
        fallbackDue: 999,
      });
      expect(doc.lines).toEqual([
        { qty: 1, name: 'Botella', total: 100000 },
        { qty: 1, name: 'Alquiler', total: 300000 },
        { qty: 1, name: 'Gastos de reserva', total: 100000 },
      ]);
      expect(doc.total).toBe(500000);
      expect(doc.due).toBe(300000);
    });
  });
});
