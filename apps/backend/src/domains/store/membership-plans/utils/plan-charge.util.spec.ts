import { TaxFiscalType } from '../../taxes/dto';
import { buildPlanCharge, toPlanTaxBreakdown } from './plan-charge.util';

const iva = (is_inclusive: boolean, rate = 0.19) => ({
  tax_rate_id: 5,
  name: 'IVA 19%',
  rate,
  tax_type: TaxFiscalType.IVA,
  is_inclusive,
});

describe('cobro de un plan con impuesto', () => {
  it('agregado: el impuesto se suma al precio', () => {
    expect(toPlanTaxBreakdown(buildPlanCharge(100000, iva(false)))).toEqual({
      name: 'IVA 19%',
      rate_percent: 19,
      is_inclusive: false,
      base: 100000,
      tax: 19000,
      total: 119000,
    });
  });

  it('incluido: se cobra el precio y el impuesto sale de adentro', () => {
    expect(buildPlanCharge(100000, iva(true))).toMatchObject({
      base: 84033.62,
      tax: 15966.38,
      total: 100000,
    });
  });

  it('un total escrito a mano es lo que se cobra, aunque el impuesto sea agregado', () => {
    const charge = buildPlanCharge(100000, iva(false), 95200);
    expect(charge).toMatchObject({ base: 80000, tax: 15200, total: 95200 });
    // La fila guarda la regla real del plan.
    expect(charge.row.is_inclusive).toBe(false);
  });

  it('escribir el mismo total no cambia el reparto', () => {
    expect(buildPlanCharge(100000, iva(false), 119000)).toEqual(
      buildPlanCharge(100000, iva(false)),
    );
  });

  it('siempre cierra al centavo', () => {
    for (const rate of [0.05, 0.08, 0.19]) {
      for (let price = 0.01; price < 200000; price += 777.77) {
        for (const inclusive of [true, false]) {
          for (const amount of [undefined, Math.round(price * 83) / 100]) {
            const rounded = Math.round(price * 100) / 100;
            const { base, tax, total } = buildPlanCharge(rounded, iva(inclusive, rate), amount);
            expect(Math.round(base * 100) + Math.round(tax * 100)).toBe(
              Math.round(total * 100),
            );
            if (amount !== undefined) expect(total).toBe(amount);
          }
        }
      }
    }
  });
});
