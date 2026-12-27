import { Prisma } from '@prisma/client';
import {
  bookedPaymentAmount,
  computePaymentSaleShare,
  prorateWithholdingLines,
  resolvePaymentReceivedSaleFields,
  settledPaymentAmount,
  splitWithholdingLines,
  readRecognizedSale,
  withOverpaidSale,
  withRecognizedSale,
} from './payment-sale-share.util';
import type { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';

/**
 * Cuenta dividida: la porción de venta de cada pago debe cuadrar el asiento de
 * `payment.received` (rama sin factura):
 *   DR caja (amount) + DR descuento = CR ingreso bruto + impuesto + flete + propina
 * y Σ porciones = totales de la orden.
 */
describe('computePaymentSaleShare', () => {
  // subtotal 10.000, descuento 1.000, IVA 1.710, flete neto 5.000, propina 900
  // ⇒ grand_total 16.610.
  const ORDER = {
    subtotal_amount: 10000,
    discount_amount: 1000,
    tax_amount: 1710,
    shipping_amount: 5000,
    tip_amount: 900,
    grand_total: 16610,
  };
  const cents = (n: number) => Math.round(n * 100);
  const balances = (amount: number, s: any) =>
    cents(amount) + cents(s.discount_amount) ===
    cents(s.subtotal_amount) +
      cents(s.tax_amount) +
      cents(s.shipping_amount) +
      cents(s.tip_amount);

  it('pago único por el total ⇒ totales de la orden intactos', () => {
    const share = computePaymentSaleShare({
      ...ORDER,
      amount: ORDER.grand_total,
      prior_amounts: [],
    });
    expect(share).toEqual({
      subtotal_amount: 10000,
      discount_amount: 1000,
      tax_amount: 1710,
      shipping_amount: 5000,
      tip_amount: 900,
    });
    expect(balances(ORDER.grand_total, share)).toBe(true);
  });

  it('tres pagos desiguales: cada asiento cuadra (D=C) y el último toma el remanente exacto', () => {
    const amounts = [3333.33, 7000.01, 6276.66];
    const shares = amounts.map((amount, i) =>
      computePaymentSaleShare({
        ...ORDER,
        amount,
        prior_amounts: amounts.slice(0, i),
      }),
    );
    shares.forEach((share, i) => {
      expect(share).not.toBeNull();
      expect(balances(amounts[i], share)).toBe(true);
    });
    const total = (key: string) =>
      shares.reduce((acc, s: any) => acc + cents(s[key]), 0) / 100;
    expect(total('subtotal_amount')).toBe(10000);
    expect(total('discount_amount')).toBe(1000);
    expect(total('tax_amount')).toBe(1710);
    expect(total('shipping_amount')).toBe(5000);
    expect(total('tip_amount')).toBe(900);
  });

  it('pago que excede lo que queda por reconocer ⇒ null (payload histórico)', () => {
    expect(
      computePaymentSaleShare({
        ...ORDER,
        amount: 10000,
        prior_amounts: [10000],
      }),
    ).toBeNull();
  });

  it('componentes que no suman el total de la orden ⇒ null', () => {
    expect(
      computePaymentSaleShare({
        ...ORDER,
        grand_total: 99999,
        amount: 100,
        prior_amounts: [],
      }),
    ).toBeNull();
  });
});

describe('resolvePaymentReceivedSaleFields', () => {
  it('suma el impuesto del envío al impuesto y deja el flete NETO', async () => {
    const tx = {
      orders: {
        findUnique: jest.fn().mockResolvedValue({
          subtotal_amount: 10000,
          discount_amount: 0,
          tax_amount: 1900,
          shipping_cost: 1190,
          shipping_tax_amount: 190,
          tip_amount: 0,
          grand_total: 13090,
        }),
      },
      payments: {
        findMany: jest.fn().mockResolvedValue([{ amount: 6545 }]),
      },
    };

    const fields = await resolvePaymentReceivedSaleFields(tx, {
      order_id: 70,
      payment_id: 902,
      amount: 6545,
    });

    // Segundo (último) pago: remanente exacto de cada componente.
    expect(fields).toEqual({
      subtotal_amount: 5000,
      discount_amount: 0,
      tax_amount: 1045,
      shipping_amount: 500,
      tip_amount: 0,
    });
    expect(tx.payments.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          order_id: 70,
          state: { in: ['succeeded', 'captured', 'partially_refunded', 'refunded'] },
          id: { not: 902 },
        },
      }),
    );
  });

  it('volver a cobrar lo devuelto sin quitar productos: el asiento cuadra', async () => {
    const tx = {
      orders: {
        findUnique: jest.fn().mockResolvedValue({
          subtotal_amount: 100000, discount_amount: 0, tax_amount: 0, shipping_cost: 0, shipping_tax_amount: 0,
          tip_amount: 0, grand_total: 100000,
          refunds: [{
            state: 'completed', amount: 30000, payment_id: 1, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, refund_items: [],
          }],
        }),
      },
      payments: {
        findMany: jest.fn().mockResolvedValue([
          { id: 1, state: 'succeeded', amount: 30000 }, { id: 2, state: 'succeeded', amount: 70000 },
        ]),
      },
    };
    expect(await resolvePaymentReceivedSaleFields(tx, { order_id: 70, payment_id: 3, amount: 30000 }))
      .toMatchObject({ subtotal_amount: 30000, discount_amount: 0, tax_amount: 0 });
  });

  it('sin orden ⇒ payload histórico en cero', async () => {
    const tx = {
      orders: { findUnique: jest.fn().mockResolvedValue(null) },
      payments: { findMany: jest.fn() },
    };
    await expect(
      resolvePaymentReceivedSaleFields(tx, {
        order_id: 1,
        payment_id: 1,
        amount: 10,
      }),
    ).resolves.toEqual({
      subtotal_amount: 0,
      tax_amount: 0,
      discount_amount: 0,
      tip_amount: 0,
    });
  });

  it('descuento de orden en cuenta dividida: el impuesto de cada porción sale de la proyección de la factura y cada asiento cuadra', async () => {
    // Caso de invoicing.service.order-discount.spec.ts (IVA 19 % + INC 8 % +
    // exento + envío con IVA, descuento 10.000 ⇒ 242.000), pagado 142.000 + 100.000.
    const order = {
      subtotal_amount: 220000,
      discount_amount: 10000,
      tax_amount: 27000,
      shipping_cost: 5000,
      shipping_tax_type: 'iva',
      shipping_tax_rate: 0.19,
      shipping_tax_amount: 798.31,
      tip_amount: 0,
      grand_total: 242000,
      order_items: [
        {
          quantity: 2,
          total_price: 100000,
          tax_amount_item: 9500,
          order_item_taxes: [{ tax_type: 'iva', tax_rate: 0.19, tax_amount: 19000 }],
        },
        {
          quantity: 1,
          total_price: 100000,
          tax_amount_item: 8000,
          order_item_taxes: [{ tax_type: 'inc', tax_rate: 0.08, tax_amount: 8000 }],
        },
        { quantity: 1, total_price: 20000, tax_amount_item: 0, order_item_taxes: [] },
      ],
    };
    const c = (n: number) => Math.round(n * 100);
    const run = async (payment_id: number, amount: number, prior: number[]) =>
      resolvePaymentReceivedSaleFields(
        {
          orders: { findUnique: jest.fn().mockResolvedValue(order) },
          payments: {
            findMany: jest
              .fn()
              .mockResolvedValue(prior.map((value) => ({ amount: value }))),
          },
        },
        { order_id: 70, payment_id, amount },
      );
    const first = await run(1, 142000, []);
    const last = await run(2, 100000, [142000]);

    for (const [fields, amount] of [
      [first, 142000],
      [last, 100000],
    ] as const) {
      const taxes = (fields.tax_breakdown ?? []).reduce(
        (sum, row) => sum + c(row.tax_amount),
        0,
      );
      expect(taxes).toBe(c(fields.tax_amount));
      // DR caja + DR 4175 = CR ingreso + impuestos + flete + propina.
      expect(c(amount) + c(fields.discount_amount)).toBe(
        c(fields.subtotal_amount) +
          taxes +
          c(fields.shipping_amount ?? 0) +
          c(fields.tip_amount),
      );
    }
    const typed = (type: string) =>
      [first, last]
        .flatMap((f) => f.tax_breakdown ?? [])
        .filter((row) => row.tax_type === type)
        .reduce((sum, row) => sum + c(row.tax_amount), 0);
    // Σ porciones = factura: IVA 18.230,76 + 798,31 del envío · INC 7.676,11.
    expect(typed('iva')).toBe(c(18230.76) + c(798.31));
    expect(typed('inc')).toBe(c(7676.11));
    expect(c(first.discount_amount) + c(last.discount_amount)).toBe(c(8906.87));
    expect(c(first.subtotal_amount) + c(last.subtotal_amount)).toBe(c(220000));
  });
  it('M6 · sin descuento: la porción de mesa lleva el desglose tipado sin cambiar montos', async () => {
    // IVA 19 % 1.900 + INC 8 % 800 + envío con IVA 190 ⇒ 23.890, pagado 10.000 + 13.890.
    const base_order = {
      subtotal_amount: 20000,
      discount_amount: 0,
      tax_amount: 2700,
      shipping_cost: 1190,
      shipping_tax_type: 'iva',
      shipping_tax_rate: 0.19,
      shipping_tax_amount: 190,
      tip_amount: 0,
      grand_total: 23890,
    };
    const order = {
      ...base_order,
      order_items: [
        {
          quantity: 1,
          total_price: 10000,
          tax_amount_item: 1900,
          order_item_taxes: [{ tax_type: 'iva', tax_rate: 0.19, tax_amount: 1900 }],
        },
        {
          quantity: 1,
          total_price: 10000,
          tax_amount_item: 800,
          order_item_taxes: [{ tax_type: 'inc', tax_rate: 0.08, tax_amount: 800 }],
        },
      ],
    };
    const c = (n: number) => Math.round(n * 100);
    const run = async (source: any, payment_id: number, amount: number, prior: number[]) =>
      resolvePaymentReceivedSaleFields(
        {
          orders: { findUnique: jest.fn().mockResolvedValue(source) },
          payments: {
            findMany: jest
              .fn()
              .mockResolvedValue(prior.map((value) => ({ amount: value }))),
          },
        },
        { order_id: 71, payment_id, amount },
      );
    const first = await run(order, 1, 10000, []);
    const last = await run(order, 2, 13890, [10000]);
    const first_legacy = await run(base_order, 1, 10000, []);
    const last_legacy = await run(base_order, 2, 13890, [10000]);

    // Montos idénticos al reparto histórico; sólo se añade el desglose.
    const { tax_breakdown: first_rows, ...first_amounts } = first;
    const { tax_breakdown: last_rows, ...last_amounts } = last;
    expect(first_amounts).toEqual(first_legacy);
    expect(last_amounts).toEqual(last_legacy);
    expect(first_legacy.tax_breakdown).toBeUndefined();

    for (const fields of [first, last]) {
      const taxes = (fields.tax_breakdown ?? []).reduce(
        (sum, row) => sum + c(row.tax_amount),
        0,
      );
      expect(taxes).toBe(c(fields.tax_amount));
    }
    const typed = (type: string) =>
      [...(first_rows ?? []), ...(last_rows ?? [])]
        .filter((row) => row.tax_type === type)
        .reduce((sum, row) => sum + c(row.tax_amount), 0);
    expect(typed('iva')).toBe(c(1900 + 190));
    expect(typed('inc')).toBe(c(800));
  });
  it('M6 · tres pagos desiguales: cada tipo de impuesto cierra al centavo entre pagos', async () => {
    // IVA 19 % 1.900,01 + INC 8 % 800,03 + envío IVA 190 ⇒ 23.890,04.
    const order = {
      subtotal_amount: 20000,
      discount_amount: 0,
      tax_amount: 2700.04,
      shipping_cost: 1190,
      shipping_tax_type: 'iva',
      shipping_tax_rate: 0.19,
      shipping_tax_amount: 190,
      tip_amount: 0,
      grand_total: 23890.04,
      order_items: [
        {
          quantity: 3,
          total_price: 10000,
          tax_amount_item: 633.34,
          order_item_taxes: [{ tax_type: 'iva', tax_rate: 0.19, tax_amount: 1900.01 }],
        },
        {
          quantity: 7,
          total_price: 10000,
          tax_amount_item: 114.29,
          order_item_taxes: [{ tax_type: 'inc', tax_rate: 0.08, tax_amount: 800.03 }],
        },
      ],
    };
    const c = (n: number) => Math.round(n * 100);
    const amounts = [7777.77, 3333.33, 12778.94];
    const shares: Awaited<ReturnType<typeof resolvePaymentReceivedSaleFields>>[] = [];
    for (let i = 0; i < amounts.length; i += 1) {
      shares.push(
        await resolvePaymentReceivedSaleFields(
          {
            orders: { findUnique: jest.fn().mockResolvedValue(order) },
            payments: {
              findMany: jest
                .fn()
                .mockResolvedValue(amounts.slice(0, i).map((amount) => ({ amount }))),
            },
          },
          { order_id: 72, payment_id: i + 1, amount: amounts[i] },
        ),
      );
    }
    for (const fields of shares) {
      expect(fields.tax_breakdown).toBeDefined();
      expect(
        fields.tax_breakdown!.reduce((acc, row) => acc + c(row.tax_amount), 0),
      ).toBe(c(fields.tax_amount));
    }
    const typed = (type: string) =>
      shares
        .flatMap((f) => f.tax_breakdown ?? [])
        .filter((row) => row.tax_type === type)
        .reduce((acc, row) => acc + c(row.tax_amount), 0);
    expect(typed('iva')).toBe(c(1900.01) + c(190));
    expect(typed('inc')).toBe(c(800.03));
  });
});

/**
 * La retención se reconoce UNA vez por orden: `splitWithholdingLines`
 * prorratea cada línea de `wh.lines` entre los tramos de un cobro
 * multimétodo en proporción a su monto, con el residuo en el ÚLTIMO tramo.
 */
/**
 * QUI-576 — cobro POS de contado a un cliente agente retenedor: la fila del
 * pago guarda lo COBRADO (neto) y la retención que saldó el resto de su
 * porción en `gateway_response.metadata.withholding_amount`.
 */
describe('settledPaymentAmount', () => {
  it('sin retención devuelve el monto cobrado', () => {
    expect(settledPaymentAmount({ amount: 6545 })).toBe(6545);
    expect(
      settledPaymentAmount({ amount: 6545, gateway_response: { change: 0 } }),
    ).toBe(6545);
  });

  it('con retención suma lo cobrado + lo retenido, al centavo', () => {
    expect(
      settledPaymentAmount({
        amount: '20000.00',
        gateway_response: { metadata: { withholding_amount: 552.67 } },
      }),
    ).toBe(20552.67);
  });

  it('ignora retenciones no positivas o no numéricas', () => {
    expect(
      settledPaymentAmount({
        amount: 100,
        gateway_response: { metadata: { withholding_amount: 'x' } },
      }),
    ).toBe(100);
    expect(
      settledPaymentAmount({
        amount: 100,
        gateway_response: { metadata: { withholding_amount: -5 } },
      }),
    ).toBe(100);
  });

  it('lee la columna withheld_amount (Decimal) antes que el metadata', () => {
    expect(
      settledPaymentAmount({
        amount: new Prisma.Decimal('97310.91'),
        withheld_amount: new Prisma.Decimal('2689.09'),
        gateway_response: { metadata: { withholding_amount: 1 } },
      }),
    ).toBe(100000);
  });

  it('withheld_amount = 0 en la columna manda sobre un metadata viejo', () => {
    expect(
      settledPaymentAmount({
        amount: 100,
        withheld_amount: 0,
        gateway_response: { metadata: { withholding_amount: 5 } },
      }),
    ).toBe(100);
  });
});

describe('resolvePaymentReceivedSaleFields — pagos previos con retención (QUI-576)', () => {
  it('el pago previo pesa lo que SALDÓ (cobrado + retención): el último toma el remanente exacto', async () => {
    // Orden 100.000 (84.034 + IVA 15.966). Tramo 1 cobró 20.000 y saldó
    // 552,67 más con retención ⇒ el tramo 2 salda 79.447,33 (cobrado
    // 77.310,91 + retención 2.136,42).
    const tx = {
      orders: {
        findUnique: jest.fn().mockResolvedValue({
          subtotal_amount: 84034,
          discount_amount: 0,
          tax_amount: 15966,
          shipping_cost: 0,
          shipping_tax_amount: 0,
          tip_amount: 0,
          grand_total: 100000,
        }),
      },
      payments: {
        findMany: jest.fn().mockResolvedValue([
          {
            amount: 20000,
            gateway_response: { metadata: { withholding_amount: 552.67 } },
          },
        ]),
      },
    };

    const fields = await resolvePaymentReceivedSaleFields(tx, {
      order_id: 4242,
      payment_id: 8,
      amount: 79447.33,
    });

    // Σ componentes del tramo = lo que saldó; el par de tramos reconoce la
    // venta completa una sola vez.
    expect(
      Math.round(fields.subtotal_amount * 100) + Math.round(fields.tax_amount * 100),
    ).toBe(7944733);
    const first = await resolvePaymentReceivedSaleFields(
      {
        ...tx,
        payments: { findMany: jest.fn().mockResolvedValue([]) },
      },
      { order_id: 4242, payment_id: 7, amount: 20552.67 },
    );
    expect(
      Math.round((first.subtotal_amount + fields.subtotal_amount) * 100),
    ).toBe(8403400);
    expect(Math.round((first.tax_amount + fields.tax_amount) * 100)).toBe(
      1596600,
    );
  });
});

describe('splitWithholdingLines', () => {
  const c = (n: number) => Math.round(n * 100);
  const RETEFUENTE: WithholdingLine = {
    withholding_type: 'retefuente',
    concept_code: 'RF-COMPRAS',
    rate: 0.025,
    base: 84034,
    amount: 2100.85,
    role: 'suffered',
    account_role: 'withholding.suffered.retefuente_receivable',
  };
  const RETEICA: WithholdingLine = {
    withholding_type: 'reteica',
    concept_code: 'RI-COMERCIO',
    rate: 0.007,
    base: 84034,
    amount: 588.24,
    role: 'suffered',
    account_role: 'withholding.suffered.reteica_receivable',
  };

  it('un solo tramo ⇒ líneas intactas envueltas en un arreglo', () => {
    expect(splitWithholdingLines([RETEFUENTE, RETEICA], [16610])).toEqual([
      [RETEFUENTE, RETEICA],
    ]);
  });

  it('sin líneas ⇒ un arreglo vacío por tramo', () => {
    expect(splitWithholdingLines([], [20000, 80000])).toEqual([[], []]);
    expect(splitWithholdingLines(undefined, [20000, 80000])).toEqual([[], []]);
  });

  it('dos tramos (20.000 / 80.000): cada línea se reparte 1:4 y Σ = original al centavo', () => {
    const [first, last] = splitWithholdingLines(
      [RETEFUENTE, RETEICA],
      [20000, 80000],
    );
    // RF: 2.100,85 × 0,2 = 420,17 exacto; RI: 588,24 × 0,2 = 117,648 ⇒ 117,64
    // hacia abajo, remanente 470,60 en el último tramo.
    expect(first).toEqual([
      { ...RETEFUENTE, amount: 420.17 },
      { ...RETEICA, amount: 117.64 },
    ]);
    expect(last).toEqual([
      { ...RETEFUENTE, amount: 1680.68 },
      { ...RETEICA, amount: 470.6 },
    ]);
    // Otros campos (tipo, concepto, tarifa, base, rol) viajan intactos.
    expect(first[0].withholding_type).toBe('retefuente');
    expect(first[0].rate).toBe(0.025);
    expect(first[0].base).toBe(84034);

    const total = (rows: WithholdingLine[][], concept: string) =>
      rows.reduce(
        (sum, leg) =>
          sum +
          c(leg.find((row) => row.concept_code === concept)?.amount ?? 0),
        0,
      );
    expect(total([first, last], 'RF-COMPRAS')).toBe(c(RETEFUENTE.amount));
    expect(total([first, last], 'RI-COMERCIO')).toBe(c(RETEICA.amount));
  });

  it('tres tramos iguales sobre 100,00: el redondeo cae en el ÚLTIMO tramo, no en el de mayor residuo', () => {
    const line: WithholdingLine = { ...RETEFUENTE, amount: 100 };
    const legs = splitWithholdingLines([line], [10000, 10000, 10000]);
    // 100,00 / 3 = 33,33333…; floor por tramo = 33,33 para los dos primeros
    // (empatados en residuo), y el remanente completo (33,34) va al ÚLTIMO,
    // no al de menor índice como haría un reparto por mayor residuo.
    expect(legs.map((leg) => leg[0]?.amount)).toEqual([33.33, 33.33, 33.34]);
    expect(legs.reduce((sum, leg) => sum + c(leg[0]?.amount ?? 0), 0)).toBe(
      c(100),
    );
  });

  it('un tramo mínimo cuya porción redondea a cero queda fuera del desglose de ese tramo', () => {
    const line: WithholdingLine = { ...RETEFUENTE, amount: 0.01 };
    const [tiny, rest] = splitWithholdingLines([line], [1, 999999]);
    // 0,01 × (1/1000000) redondea a 0 centavos ⇒ el tramo mínimo no lleva
    // esa línea; el remanente completo (el centavo entero) va al último.
    expect(tiny).toEqual([]);
    expect(rest).toEqual([{ ...line, amount: 0.01 }]);
  });
});

// PR #858 hallazgo 3 — con abonos previos, el cobro sólo reconoce la porción
// de la retención que le corresponde (Σ tramos / grand_total).
describe('prorateWithholdingLines', () => {
  const retefuente: WithholdingLine = {
    withholding_type: 'retefuente',
    concept_code: 'RF-COMPRAS',
    concept_id: 5,
    rate: 0.025,
    base: 100000,
    amount: 2500,
    role: 'suffered',
    account_role: 'withholding.suffered.retefuente_receivable',
  } as WithholdingLine;
  const reteiva: WithholdingLine = {
    ...retefuente,
    withholding_type: 'reteiva',
    concept_code: 'RIVA',
    concept_id: 6,
    rate: 0.15,
    base: 19000,
    amount: 2850,
    account_role: 'withholding.suffered.reteiva_receivable',
  } as WithholdingLine;

  it('cobro por el total: devuelve las MISMAS líneas (identidad)', () => {
    const lines = [retefuente, reteiva];
    expect(prorateWithholdingLines(lines, 119000, 119000)).toBe(lines);
  });

  it('sin grand_total (0 o ausente) no prorratea', () => {
    const lines = [retefuente];
    expect(prorateWithholdingLines(lines, 50000, 0)).toBe(lines);
  });

  it('sin líneas o porción cero devuelve []', () => {
    expect(prorateWithholdingLines(undefined, 10, 100)).toEqual([]);
    expect(prorateWithholdingLines([retefuente], 0, 100)).toEqual([]);
  });

  it('abono del 40 %: escala monto y base, conserva la tarifa', () => {
    const [line] = prorateWithholdingLines([retefuente], 47600, 119000);
    expect(line.amount).toBe(1000);
    expect(line.base).toBe(40000);
    expect(line.rate).toBe(0.025);
    expect(line.concept_id).toBe(5);
  });

  it('residuo por mayor resto: Σ porciones = round(Σ líneas × factor) al centavo', () => {
    // 1/3 de 25,00 + 28,50 = 53,50 → 17,83 (17,8333…)
    const out = prorateWithholdingLines(
      [
        { ...retefuente, amount: 25 },
        { ...reteiva, amount: 28.5 },
      ],
      100,
      300,
    );
    const cents = out.map((line) => Math.round(line.amount * 100));
    expect(cents.reduce((a, b) => a + b, 0)).toBe(1783);
    // 833,33 y 950 → floors 833 + 950 = 1783, sin resto que repartir.
    expect(cents).toEqual([833, 950]);
  });

  it('el resto va a la línea de mayor fracción', () => {
    // 2/3 de 0,10 + 0,10 = 0,1333… → 13 ¢; raw 6,67 y 6,67 → floors 6+6, resto 1 a la primera.
    const out = prorateWithholdingLines(
      [
        { ...retefuente, amount: 0.1 },
        { ...reteiva, amount: 0.1 },
      ],
      2,
      3,
    );
    expect(out.map((line) => Math.round(line.amount * 100))).toEqual([7, 6]);
  });

  it('una línea que queda en cero se descarta', () => {
    const out = prorateWithholdingLines(
      [
        { ...retefuente, amount: 1000 },
        { ...reteiva, amount: 0.01 },
      ],
      1,
      1000,
    );
    expect(out).toHaveLength(1);
    expect(out[0].concept_id).toBe(5);
    expect(out[0].amount).toBe(1);
  });
});

/** QUI-1343 — la cuenta de una mesa crece después de un pago parcial. */
describe('resolvePaymentReceivedSaleFields — lo que un pago previo ya reconoció', () => {
  const resolve = (order: any, prior: any[], amount: number) =>
    resolvePaymentReceivedSaleFields(
      {
        orders: {
          findUnique: jest.fn().mockResolvedValue({
            discount_amount: 0, tax_amount: 0, shipping_cost: 0, shipping_tax_amount: 0, tip_amount: 0,
            ...order,
          }),
        },
        payments: { findMany: jest.fn().mockResolvedValue(prior) },
      },
      { order_id: 1, payment_id: 9, amount },
    );
  const paid = (amount: number, sale: any) => ({
    amount,
    gateway_response: withRecognizedSale(null, sale),
  });
  const line = (total_price: number, tax: number) => ({
    quantity: 1, total_price, tax_amount_item: tax,
    order_item_taxes: tax ? [{ tax_type: 'inc', tax_amount: tax, tax_rate: 0.08 }] : [],
  });

  it('54.000 con INC 4.000 y luego 40.000 sin impuesto: el saldo no reconoce más INC', async () => {
    const first = await resolve(
      { subtotal_amount: 50000, tax_amount: 4000, grand_total: 54000, order_items: [line(50000, 4000)] },
      [],
      54000,
    );
    expect(first).toMatchObject({ subtotal_amount: 50000, tax_amount: 4000 });

    const second = await resolve(
      {
        subtotal_amount: 90000, tax_amount: 4000, grand_total: 94000,
        order_items: [line(50000, 4000), line(40000, 0)],
      },
      [paid(54000, first)],
      40000,
    );
    expect(second).toMatchObject({ subtotal_amount: 40000, tax_amount: 0, tip_amount: 0 });
  });

  it('60.000 sin propina y luego 45.000 con 5.000 de propina: toda la propina va en el saldo', async () => {
    const fields = await resolve(
      { subtotal_amount: 100000, tip_amount: 5000, grand_total: 105000 },
      [paid(60000, { subtotal_amount: 60000, discount_amount: 0, tax_amount: 0, tip_amount: 0 })],
      45000,
    );
    expect(fields).toMatchObject({ subtotal_amount: 40000, tip_amount: 5000 });
  });

  it('el saldo pagado con dos métodos cierra al centavo con lo ya reconocido', async () => {
    const order = { subtotal_amount: 100000, tip_amount: 5000, grand_total: 105000 };
    const recorded = paid(60000, { subtotal_amount: 60000, discount_amount: 0, tax_amount: 0, tip_amount: 0 });
    const a = await resolve(order, [recorded], 15000.01);
    const b = await resolve(order, [recorded, { amount: 15000.01 }], 29999.99);
    expect(a.subtotal_amount + b.subtotal_amount).toBeCloseTo(40000, 2);
    expect(a.tip_amount + b.tip_amount).toBeCloseTo(5000, 2);
  });

  it('si lo guardado ya no cabe en la orden, usa el reparto de siempre y el asiento cuadra', async () => {
    const order = { subtotal_amount: 96000, tax_amount: 1000, grand_total: 97000 };
    const sale = { subtotal_amount: 50000, discount_amount: 0, tax_amount: 4000, tip_amount: 0 };
    const fields = await resolve(order, [paid(54000, sale)], 43000);
    expect(fields).toEqual(await resolve(order, [{ amount: 54000 }], 43000));
    expect(fields.subtotal_amount + fields.tax_amount).toBeCloseTo(43000, 2);
  });
});

describe('volver a cobrar con otro pago vigente por una devolución parcial', () => {
  const line = {
    quantity: 1, total_price: 100000, tax_amount_item: 8000,
    order_item_taxes: [{ tax_type: 'inc', tax_amount: 8000, tax_rate: 0.08 }],
  };
  const resolve = (order: any, prior: any[], amount: number) =>
    resolvePaymentReceivedSaleFields(
      {
        orders: {
          findUnique: jest.fn().mockResolvedValue({
            discount_amount: 0, tax_amount: 0, shipping_cost: 0, shipping_tax_amount: 0, ...order,
          }),
        },
        payments: { findMany: jest.fn().mockResolvedValue(prior) },
      },
      { order_id: 1, payment_id: 9, amount },
    );
  const refunded = (amount: number, charged_tip?: number) => ({
    state: 'partially_refunded', amount, gateway_response: charged_tip == null ? {} : { charged_tip },
  });
  const cents = (n: number) => Math.round(n * 100);
  const sum = (shares: any[], key: string) =>
    shares.reduce((total, share) => total + cents(share[key]), 0) / 100;

  it('consumo 100.000 y propina 10.000 en dos cobros: se anula uno y las propinas asentadas suman 5.000', async () => {
    const first = await resolve({ subtotal_amount: 100000, tip_amount: 10000, grand_total: 110000 }, [], 55000);
    expect(first).toMatchObject({ subtotal_amount: 50000, tip_amount: 5000 });

    const after = { subtotal_amount: 100000, tip_amount: 5000, grand_total: 105000 };
    const again = await resolve(after, [refunded(55000, 5000)], 50000);
    expect(again).toMatchObject({ subtotal_amount: 50000, tip_amount: 0 });
    expect(sum([first, again], 'tip_amount')).toBe(5000);
    expect(sum([first, again], 'subtotal_amount')).toBe(100000);
  });

  it('con propina nueva en el segundo cobro, toda la nueva es de él', async () => {
    const order = { subtotal_amount: 100000, tip_amount: 9000, grand_total: 109000 };
    const again = await resolve(order, [refunded(55000, 5000)], 54000);
    expect(again).toMatchObject({ subtotal_amount: 50000, tip_amount: 4000 });
  });

  it('con impuesto y dos métodos, venta, impuesto por tipo y propina cierran al centavo', async () => {
    const base = { subtotal_amount: 100000, tax_amount: 8000, order_items: [line] };
    const first = await resolve({ ...base, tip_amount: 10000, grand_total: 118000 }, [], 59000);
    expect(first).toMatchObject({ subtotal_amount: 50000, tax_amount: 4000, tip_amount: 5000 });

    const after = { ...base, tip_amount: 5000, grand_total: 113000 };
    const kept = refunded(59000, 5000);
    const a = await resolve(after, [kept], 20000.01);
    const b = await resolve(after, [kept, { state: 'succeeded', amount: 20000.01 }], 33999.99);
    const all = [first, a, b];
    expect(sum(all, 'subtotal_amount')).toBe(100000);
    expect(sum(all, 'tax_amount')).toBe(8000);
    expect(sum(all, 'tip_amount')).toBe(5000);
    const typed = all.flatMap((share) => share.tax_breakdown ?? []);
    expect(typed.every((row) => row.tax_type === 'inc')).toBe(true);
    expect(sum(typed, 'tax_amount')).toBe(8000);
  });

  it('con descuento de orden también cierra: neto, impuesto y propina', async () => {
    const base = {
      subtotal_amount: 100000, discount_amount: 10000, tax_amount: 8000,
      order_items: [{ ...line, discount_amount: 0 }],
    };
    const first = await resolve({ ...base, tip_amount: 10000, grand_total: 108000 }, [], 54000);
    const again = await resolve(
      { ...base, tip_amount: 5000, grand_total: 103000 }, [refunded(54000, 5000)], 49000,
    );
    expect(sum([first, again], 'tip_amount')).toBe(5000);
    for (const [share, amount] of [[first, 54000], [again, 49000]] as const) {
      expect(cents(share.subtotal_amount - share.discount_amount + share.tax_amount +
        (share.shipping_amount ?? 0) + share.tip_amount)).toBe(cents(amount));
    }
    expect(cents(first.tax_amount)).toBe(cents(again.tax_amount));
  });

  it('usa la porción que guardó un pago de mesa devuelto en parte', async () => {
    const sale = { subtotal_amount: 50000, discount_amount: 0, tax_amount: 0, tip_amount: 5000 };
    const kept = { state: 'partially_refunded', amount: 55000, gateway_response: withRecognizedSale(null, sale) };
    const again = await resolve({ subtotal_amount: 100000, tip_amount: 5000, grand_total: 105000 }, [kept], 50000);
    expect(again).toMatchObject({ subtotal_amount: 50000, tip_amount: 0 });
  });

  it('sin la nota, o si el pago devuelto ya no cabe en la orden, reparte como siempre', async () => {
    const order = { subtotal_amount: 100000, tip_amount: 5000, grand_total: 105000 };
    const usual = await resolve(order, [], 60000);
    expect(await resolve(order, [refunded(55000)], 60000)).toEqual(usual);
    expect(await resolve(order, [refunded(55000, 5000)], 60000)).toEqual(usual);
    expect(await resolve(order, [refunded(55000, 6000)], 60000)).toEqual(usual);
  });
});

describe('QUI-1343: pago de más', () => {
  const sale = { subtotal_amount: 8000, discount_amount: 0, tax_amount: 2000, tip_amount: 0 };

  it('asienta solo lo que cabía: 60.000 recibidos, 50.000 de más', () => {
    const response = withOverpaidSale({ a: 1 }, sale, 50000);
    expect(response).toMatchObject({ a: 1, overpaid_amount: 50000 });
    expect(bookedPaymentAmount(response, 60000)).toBe(10000);
    expect(readRecognizedSale(response, 60000)).toMatchObject({ subtotal_amount: 8000, tax_amount: 2000 });
    // Sin la marca, 10.000 no explican un pago de 60.000.
    expect(readRecognizedSale(withRecognizedSale({}, sale), 60000)).toBeNull();
  });

  it('un pago normal asienta todo', () => {
    expect(bookedPaymentAmount(null, 60000)).toBe(60000);
    expect(bookedPaymentAmount(withRecognizedSale({}, sale), 10000)).toBe(10000);
  });
});
