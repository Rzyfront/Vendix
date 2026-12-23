import { Prisma } from '@prisma/client';
import { buildManualRefundFiscalPayload } from './manual-refund-accounting.util';

const D = (value: number | string) => new Prisma.Decimal(value);

const order = () => ({
  grand_total: D(133), tip_amount: D(10), tax_amount: D(11), shipping_cost: D(12),
  shipping_tax_amount: D(2), shipping_tax_type: 'iva',
  order_items: [{ order_item_taxes: [
    { tax_type: 'inc', tax_amount: D(8) },
    { tax_type: 'iva', tax_amount: D(3) },
  ] }],
});
const refund = (overrides: Record<string, unknown> = {}) => ({
  id: 1, amount: D(133), subtotal_refund: D(100), tax_refund: D(11),
  shipping_refund: D(12), notes: 'Cancelación; pagos en efectivo: 1', refund_items: [], ...overrides,
});

describe('manual refund fiscal reconstruction', () => {
  it('separates tip liability, typed product taxes and tax inside gross shipping', () => {
    const result = buildManualRefundFiscalPayload(order(), refund(), []);
    expect(result).toEqual(expect.objectContaining({
      amount: 133, subtotal: 100, tip_amount: 10, shipping: 12,
      tax_amount: 13, is_full_refund: true,
      tax_breakdown: expect.arrayContaining([
        { tax_type: 'inc', tax_amount: 8 },
        { tax_type: 'iva', tax_amount: 3 },
        { tax_type: 'iva', tax_amount: 2 },
      ]),
    }));
  });

  it('does not relabel an unexplained historical fee as a tip', () => {
    expect(() => buildManualRefundFiscalPayload(
      { ...order(), tip_amount: D(0) }, refund(), [],
    )).toThrow(/REF_TAX_BREAKDOWN_MISSING_001/);
  });

  it('recovers an existing cancellation row whose subtotal embedded tip', () => {
    const legacy = refund({ subtotal_refund: D(110) });
    const result = buildManualRefundFiscalPayload(order(), legacy, []);
    expect(result).toEqual(expect.objectContaining({ subtotal: 100, tip_amount: 10 }));
  });

  it('leaves an unmarked legacy row unresolved rather than assuming its subtotal contains tip', () => {
    expect(() => buildManualRefundFiscalPayload(order(),
      refund({ subtotal_refund: D(110), notes: 'manual payout' }), [],
    )).toThrow(/lacks cancellation evidence/);
  });

  it('fails closed when product tax cannot be typed', () => {
    expect(() => buildManualRefundFiscalPayload(
      { ...order(), order_items: [] }, refund(), [],
    )).toThrow(/product tax has no typed source/);
  });

  it('does not allocate more tip than remains after earlier completed refunds', () => {
    const prior = refund({ id: 2, amount: D(5), subtotal_refund: D(0), tax_refund: D(0), shipping_refund: D(0) });
    expect(() => buildManualRefundFiscalPayload(order(), refund(), [prior])).toThrow(/available tip/);
  });

  it('accepts the ADR-12 leg marker as cancellation evidence (PR #843 finding 2)', () => {
    const adr12 = refund({ subtotal_refund: D(110), notes: 'Cancelación ADR-12; pierna pago #7 (tarjeta)' });
    const result = buildManualRefundFiscalPayload(order(), adr12, []);
    expect(result).toEqual(expect.objectContaining({ subtotal: 100, tip_amount: 10 }));
  });

  describe('QUI-1311 — pierna ADR-13 pendiente que se cierra a mano', () => {
    const leg = (overrides: Record<string, unknown>) =>
      refund({ tax_refund: D(0), notes: 'Cancelación ADR-13; pierna pago #7 (wompi)', ...overrides });

    it('asienta solo lo que había entrado a los libros', () => {
      const row = leg({
        amount: D(8012), subtotal_refund: D(8000), shipping_refund: D(12),
        gateway_response: { manual_payout_required: true, unbooked_amount: 8000 },
      });
      expect(buildManualRefundFiscalPayload(order(), row, [])).toEqual(
        expect.objectContaining({ amount: 12, subtotal: 0, shipping: 12, tip_amount: 0 }),
      );
    });

    it('si nada se asentó, no queda nada por reversar', () => {
      const row = leg({
        amount: D(8000), subtotal_refund: D(8000), shipping_refund: D(0),
        gateway_response: { unbooked_amount: 8000 },
      });
      expect(buildManualRefundFiscalPayload(order(), row, [])).toEqual(
        expect.objectContaining({ amount: 0, subtotal: 0 }),
      );
    });

    it('la propina devuelta sale de su pasivo', () => {
      const row = leg({ amount: D(22), subtotal_refund: D(0), shipping_refund: D(12) });
      expect(buildManualRefundFiscalPayload(order(), row, [])).toEqual(
        expect.objectContaining({ amount: 22, subtotal: 0, shipping: 12, tip_amount: 10 }),
      );
    });

    it('propina ya devuelta y envío restante pagado con efectivo y en línea: la segunda pierna también se explica', () => {
      const none = { subtotal_refund: D(0), tax_refund: D(0) };
      const tipBack = refund({
        id: 2, ...none, amount: D(10), shipping_refund: D(0), refund_items: [{ tax_amount: D(0), order_items: { order_item_taxes: [] } }],
      });
      const cash = refund({ id: 3, ...none, amount: D(6), shipping_refund: D(6) });
      const row = leg({ id: 4, ...none, amount: D(6), shipping_refund: D(6) });
      expect(buildManualRefundFiscalPayload(order(), row, [tipBack, cash])).toEqual(
        expect.objectContaining({ amount: 6, subtotal: 0, shipping: 6, tip_amount: 0 }),
      );
    });

    it('no acepta más dinero sin asiento que el devuelto', () => {
      const row = leg({
        amount: D(100), subtotal_refund: D(100), shipping_refund: D(0), gateway_response: { unbooked_amount: 101 },
      });
      expect(() => buildManualRefundFiscalPayload(order(), row, [])).toThrow(/unbooked money/);
    });
  });

  describe('QUI-1293 — reembolso por ítems que devolvió propina', () => {
    const itemRow = (overrides: Record<string, unknown> = {}) =>
      refund({
        notes: null,
        refund_items: [{ tax_amount: D(11), order_items: { order_item_taxes: [
          { tax_type: 'inc', tax_amount: D(8) },
          { tax_type: 'iva', tax_amount: D(3) },
        ] } }],
        ...overrides,
      });

    it('lee el residuo como propina y la separa del ingreso', () => {
      const result = buildManualRefundFiscalPayload(order(), itemRow(), []);
      expect(result).toEqual(expect.objectContaining({
        amount: 133, subtotal: 100, tip_amount: 10, is_full_refund: true,
      }));
    });

    it('dos parciales con propina no pasan la propina cobrada', () => {
      const first = itemRow({ id: 2, amount: D(66.5), subtotal_refund: D(50), tax_refund: D(5.5), shipping_refund: D(6) });
      // first leaves 5 of tip; the second claims 10 → refused.
      expect(() => buildManualRefundFiscalPayload(order(), itemRow(), [first])).toThrow(/available tip/);
    });

    it('sin propina en la orden, un residuo en un reembolso por ítems sigue sin explicación', () => {
      expect(() => buildManualRefundFiscalPayload(
        { ...order(), tip_amount: D(0) }, itemRow(), [],
      )).toThrow(/unexplained amount/);
    });
  });
});
