import { computePaymentSaleShare } from './payment-sale-share.util';
import { chargedTipField, resolveChargedTips, tipRemovedByVoid } from './payment-charged-tip.util';

const pay = (amount: number, charged_tip?: number, state = 'succeeded') => ({
  state,
  amount,
  withheld_amount: 0,
  gateway_response: { change: 0, ...chargedTipField(charged_tip) },
});
const txWith = (tip_amount: number | null, payments: unknown[], grand_total = 0) =>
  ({ orders: { findFirst: jest.fn().mockResolvedValue({ tip_amount, grand_total, payments }) } }) as any;

describe('resolveChargedTips: qué propina trae cada cobro', () => {
  it('un solo pago trae toda la propina de la orden', async () => {
    expect(await resolveChargedTips(txWith(10000, []), 1, [110000])).toEqual([10000]);
  });

  it('sin propina anota 0, para saberlo después', async () => {
    expect(await resolveChargedTips(txWith(null, []), 1, [50000])).toEqual([0]);
  });

  it('el segundo cobro trae solo la que se agregó con él', async () => {
    expect(await resolveChargedTips(txWith(14000, [pay(60000, 10000)]), 1, [54000])).toEqual([4000]);
  });

  it('varios métodos: se reparte por monto y cierra al centavo', async () => {
    const tips = await resolveChargedTips(txWith(100, []), 1, [10, 10, 10]);
    expect(tips).toEqual([33.33, 33.33, 33.34]);
  });

  it('dos cobros parciales: cada uno anota la misma propina que su asiento', async () => {
    const booked = (amount: number, prior_amounts: number[]) =>
      computePaymentSaleShare({
        subtotal_amount: 100000, tax_amount: 0, tip_amount: 10000, grand_total: 110000, amount, prior_amounts,
      })?.tip_amount;

    const first = await resolveChargedTips(txWith(10000, [], 110000), 1, [5000]);
    expect(first).toEqual([454.55]);
    expect(first[0]).toBe(booked(5000, []));

    const second = await resolveChargedTips(txWith(10000, [pay(5000, first[0])], 110000), 1, [105000]);
    expect(second).toEqual([9545.45]);
    expect(second[0]).toBe(booked(105000, [5000]));
  });

  it('un abono con varios métodos reparte solo la parte del abono', async () => {
    expect(await resolveChargedTips(txWith(10000, [], 110000), 1, [22000, 33000])).toEqual([2000, 3000]);
  });

  it('la propina agregada con el último cobro sigue siendo toda de él', async () => {
    expect(await resolveChargedTips(txWith(4000, [pay(60000, 0)], 114000), 1, [54000])).toEqual([4000]);
  });

  it('un pago anulado o pendiente no cuenta; uno devuelto en parte sí', async () => {
    const payments = [pay(1, 900, 'cancelled'), pay(1, 900, 'pending'), pay(1, 3000, 'partially_refunded')];
    expect(await resolveChargedTips(txWith(5000, payments), 1, [1])).toEqual([2000]);
  });

  it('si de un pago anterior no se sabe, no anota nada', async () => {
    expect(await resolveChargedTips(txWith(5000, [pay(1000)]), 1, [1000])).toEqual([]);
    expect(chargedTipField(undefined)).toEqual({});
  });
});

describe('tipRemovedByVoid: qué propina se va con el cobro', () => {
  const removed = (input: Partial<Parameters<typeof tipRemovedByVoid>[0]>) =>
    tipRemovedByVoid({
      tip_amount: 10000, voided: [pay(110000)], kept: [], hasOtherMoney: false, refunded_tip_cents: 0, ...input,
    }).toNumber();

  it('sin otro dinero vigente se va toda, aunque el pago sea anterior a la nota', () => {
    expect(removed({})).toBe(10000);
  });

  it('con otro pago vigente, solo la del pago anulado', () => {
    expect(removed({ voided: [pay(50000, 4000)], kept: [pay(60000, 6000)] })).toBe(4000);
    expect(removed({ voided: [pay(50000, 0)], kept: [pay(60000)] })).toBe(0);
  });

  it('si solo se sabe la de los que quedan, se va el resto', () => {
    expect(removed({ voided: [pay(50000)], kept: [pay(60000, 6000)] })).toBe(4000);
  });

  it('si no se sabe ninguna, no inventa un reparto', () => {
    expect(removed({ voided: [pay(50000)], kept: [pay(60000)] })).toBe(0);
    expect(removed({ hasOtherMoney: true })).toBe(0);
  });

  it('usa la porción que asentó un pago confirmado en la mesa', () => {
    const table = {
      amount: 54000,
      withheld_amount: 0,
      gateway_response: { recognized_sale: {
        subtotal_amount: 50000, discount_amount: 0, tax_amount: 0, shipping_amount: 0, tip_amount: 4000,
      } },
    };
    expect(removed({ voided: [table], kept: [pay(56000)] })).toBe(4000);
  });

  it('la propina ya devuelta al cliente no se vuelve a quitar', () => {
    expect(removed({ voided: [pay(50000, 4000)], kept: [pay(60000, 6000)], refunded_tip_cents: 1000000 })).toBe(0);
  });
});
