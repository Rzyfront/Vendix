import {
  adjustPayable,
  adjustmentPayableReduction,
  adjustmentWithholdingLines,
  adjustmentWithholdingScalar,
  assertAdjustmentFitsOriginal,
} from './support-document-adjustment.util';

describe('nota de ajuste al documento soporte', () => {
  const original = {
    subtotal_amount: 1000,
    tax_amount: 190,
    withholding_amount: 68.5,
  };
  const retefuente = {
    concept_id: 1,
    withholding_type: 'retefuente',
    base_amount: 1000,
    withholding_rate: 0.04,
    withholding_amount: 40,
    concept: { code: 'RF', name: 'Servicios', account_code: null },
  };
  const reteiva = {
    ...retefuente,
    concept_id: 2,
    withholding_type: 'reteiva',
    base_amount: 190,
    withholding_rate: 0.15,
    withholding_amount: 28.5,
  };

  it('devuelve cada retención en proporción a su base', () => {
    const lines = adjustmentWithholdingLines(
      { subtotal_amount: 500, tax_amount: 0 },
      original,
      [retefuente, reteiva],
      [],
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ concept_id: 1, base: 500, amount: 20 });
  });

  it('la ReteIVA se devuelve según el IVA, o según todo el impuesto si así se calculó', () => {
    // Compra de 1.000 con IVA 190 y consumo 80; la nota devuelve solo el consumo.
    const purchase = { subtotal_amount: 1000, tax_amount: 270, iva_amount: 190 };
    const only_inc = { subtotal_amount: 500, tax_amount: 80, iva_amount: 0 };
    const full = purchase;
    const old_row = { ...reteiva, base_amount: 270, withholding_amount: 40.5 };
    const amounts = (note: typeof full, row: typeof reteiva) =>
      adjustmentWithholdingLines(note, purchase, [row], []).map((line) => line.amount);
    expect(amounts(only_inc, reteiva)).toEqual([]);
    expect(amounts(full, reteiva)).toEqual([28.5]);
    expect(amounts(only_inc, old_row)).toEqual([12]);
    expect(amounts(full, old_row)).toEqual([40.5]);
  });

  it('entre varias notas nunca devuelve más de lo retenido', () => {
    const [line] = adjustmentWithholdingLines(
      { subtotal_amount: 1000, tax_amount: 190 },
      original,
      [retefuente],
      [{ concept_id: 1, base_amount: -750, withholding_amount: -30 }],
    );
    expect(line.amount).toBe(10);
  });

  it('tres notas por tercios devuelven toda la retención, sin dejar un centavo', () => {
    const note = (subtotal_amount: number, earlier: number) =>
      adjustmentWithholdingLines(
        { subtotal_amount, tax_amount: 0 },
        original,
        [retefuente],
        Array.from({ length: earlier }, () => ({
          concept_id: 1,
          base_amount: -333.33,
          withholding_amount: -13.33,
        })),
      )[0].amount;
    expect(note(333.33, 0)).toBe(13.33);
    expect(note(333.33, 1)).toBe(13.33);
    expect(note(333.34, 2)).toBe(13.34);
  });

  it('sin desglose devuelve el valor en proporción', () => {
    expect(
      adjustmentWithholdingScalar({ subtotal_amount: 500, tax_amount: 0 }, original),
    ).toBe(34.25);
  });

  it('no deja deuda en un documento anterior, cuya cuenta nació sin restar la retención', () => {
    const note = { total_amount: 1_190_000, withholding_amount: 40_000 };
    // Anterior: el documento no descontó nada y la retención se registró aparte.
    expect(Number(adjustmentPayableReduction(note, 0, [40_000]))).toBe(1_190_000);
    // Anterior, con un valor escrito a mano distinto del registrado.
    expect(Number(adjustmentPayableReduction(note, 100_000, [40_000]))).toBe(1_090_000);
    // Actual: la cuenta nació neta.
    expect(Number(adjustmentPayableReduction(note, 40_000, [40_000]))).toBe(1_150_000);
    // Sin desglose registrado manda el valor de la nota.
    expect(Number(adjustmentPayableReduction(note, 40_000, []))).toBe(1_150_000);
  });

  describe('tope entre notas', () => {
    const document = {
      id: 5,
      invoice_number: 'DS100',
      total_amount: 1190,
      tax_amount: 190,
    };
    const check = (
      adjusted: number,
      pending: string | null,
      total: number,
      tax = 0,
      adjusted_tax = 0,
    ) =>
      assertAdjustmentFitsOriginal(
        {
          invoices: {
            aggregate: jest.fn().mockResolvedValue({ _sum: { total_amount: adjusted, tax_amount: adjusted_tax },
            }),
            findFirst: jest
              .fn()
              .mockResolvedValue(pending ? { invoice_number: pending } : null),
          },
        },
        document,
        { total_amount: total, tax_amount: tax },
      );

    it('dice qué nota sin aceptar ocupa el cupo, no que ya se ajustó', async () => {
      const error = await check(1190, 'NA7', 100).catch((e) => e);
      expect(error.message).toContain('La nota NA7 aún no está aceptada');
      expect(error.message).not.toContain('ya fue ajustado');
    });

    it('con todas aceptadas dice que ya se ajustó, y lo que cabe pasa', async () => {
      await expect(check(1190, null, 100, 0, 190)).rejects.toThrow('ya fue ajustado por completo');
      await expect(check(1000, 'NA7', 190, 30, 160)).resolves.toBeUndefined();
    });

    it('no deja devolver la compra completa sin su IVA', async () => {
      await expect(check(0, null, 1190, 0)).rejects.toThrow('el mismo impuesto de la compra');
      await expect(check(0, null, 1190, 190)).resolves.toBeUndefined();
      await expect(check(0, null, 1000, 0)).resolves.toBeUndefined();
    });

    it('no deja devolver más IVA del que queda', async () => {
      await expect(check(595, null, 595, 100, 95)).rejects.toThrow(
        'devuelve $100.00 de impuesto y al documento DS100 le quedan $95.00',
      );
      await expect(check(595, null, 595, 95, 95)).resolves.toBeUndefined();
    });
  });

  it('baja la cuenta por pagar y separa lo ya pagado de más', () => {
    const open = adjustPayable(
      { original_amount: 1150, paid_amount: 0, balance: 1150, status: 'pending' },
      575,
    );
    expect(Number(open.balance)).toBe(575);
    expect(open.status).toBe('pending');
    expect(Number(open.in_favor)).toBe(0);

    const paid = adjustPayable(
      { original_amount: 1150, paid_amount: 1000, balance: 150, status: 'partial' },
      575,
    );
    expect(Number(paid.balance)).toBe(0);
    expect(paid.status).toBe('paid');
    expect(Number(paid.in_favor)).toBe(425);
  });
});
