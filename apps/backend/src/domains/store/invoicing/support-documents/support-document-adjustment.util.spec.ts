import {
  adjustPayable,
  adjustmentPayableReduction,
  adjustmentWithholdingLines,
  adjustmentWithholdingScalar,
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

  it('entre varias notas nunca devuelve más de lo retenido', () => {
    const [line] = adjustmentWithholdingLines(
      { subtotal_amount: 1000, tax_amount: 190 },
      original,
      [retefuente],
      [{ concept_id: 1, withholding_amount: -30 }],
    );
    expect(line.amount).toBe(10);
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
