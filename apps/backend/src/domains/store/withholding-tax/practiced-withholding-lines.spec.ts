import { Prisma } from '@prisma/client';
import {
  buildPracticedWithholdingLines,
  practicedWithholdingProblem,
  supportDocumentIva,
} from './practiced-withholding-lines';

const concept = (id: number, withholding_type: string, rate: number) => ({
  id,
  code: `C${id}`,
  name: `Concepto ${id}`,
  withholding_type,
  account_code: null,
  rate: new Prisma.Decimal(rate),
  min_uvt_threshold: new Prisma.Decimal(0),
  official_code: null,
  official_since: null,
});

describe('retenciones practicadas en un documento soporte', () => {
  it('la reteIVA sale del IVA y las demás del subtotal', async () => {
    const lines = await buildPracticedWithholdingLines(
      {} as never,
      [concept(1, 'retefuente', 0.04), concept(2, 'reteiva', 0.15)] as never,
      '2026-12-01',
      { subtotal: new Prisma.Decimal(1000), iva_amount: new Prisma.Decimal(190) },
    );
    expect(lines.map(({ base, amount, role }) => [base, amount, role])).toEqual([
      [1000, 40, 'practiced'],
      [190, 28.5, 'practiced'],
    ]);
  });

  it('el IVA no incluye el impuesto al consumo; un impuesto sin tipo es IVA', () => {
    const iva = (tax: number, taxes: Array<{ tax_type: string | null; tax_amount: number }>) =>
      supportDocumentIva(tax, taxes).toNumber();
    expect(iva(80_000, [{ tax_type: 'inc', tax_amount: 80_000 }])).toBe(0);
    expect(
      iva(270_000, [
        { tax_type: 'iva', tax_amount: 190_000 },
        { tax_type: 'inc', tax_amount: 80_000 },
      ]),
    ).toBe(190_000);
    expect(iva(190_000, [{ tax_type: null, tax_amount: 190_000 }])).toBe(190_000);
    expect(iva(190_000, [])).toBe(190_000);
  });

  it('rechaza una retención en cero o que se lleva toda la compra', () => {
    const line = (amount: number) => ({ amount }) as never;
    const total = new Prisma.Decimal(100);
    expect(practicedWithholdingProblem([line(0)], total)).toMatch(/cero/);
    expect(practicedWithholdingProblem([line(100)], total)).toMatch(/superar/);
    expect(practicedWithholdingProblem([line(4)], total)).toBeNull();
    expect(practicedWithholdingProblem([], total)).toBeNull();
  });
});
