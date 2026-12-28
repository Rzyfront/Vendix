import { OrdersService } from './orders.service';
import { resolveServerLineTax } from './utils/server-line-tax.util';
import { normalizePaymentLegs } from '../payments/utils/payment-legs.util';

/**
 * Contrato POS en el editor de órdenes ("Modificar orden"): el descuento se
 * traslada a la BASE y el impuesto se recalcula sobre la base descontada.
 * Los helpers son puros: se invocan sobre el prototipo sin construir el servicio.
 */
describe('OrdersService editor discount contract', () => {
  const proto = OrdersService.prototype as any;
  const self = {
    plannedLinePreDiscountTax: proto.plannedLinePreDiscountTax,
    grossOfPlannedLines: proto.grossOfPlannedLines,
    undiscountedPlannedLines: proto.undiscountedPlannedLines,
  } as any;
  self.plannedLinePreDiscountTax = proto.plannedLinePreDiscountTax.bind(self);
  const apply = (lines: any[], gross: number) =>
    proto.applyGrossDiscountToPlannedLines.call(self, lines, gross);

  const line = (base: number, taxAmount = base * 0.19) => ({
    unit_price: base, total_price: base, tax_rate: 0.19,
    tax_amount_item: taxAmount, final_unit_price: base * 1.19,
    line_tax_total: taxAmount,
    taxes: [{ tax_rate_id: 1, tax_name: 'IVA', tax_rate: 0.19,
      tax_amount: taxAmount, tax_type: 'VAT', is_compound: false,
      is_inclusive: false }],
    source: 'catalog',
  });

  it('cupón 100 % ⇒ base 0, impuesto 0 y descuento de base = base', () => {
    const r = apply([line(1000)], 1190);
    expect(r.tax).toBe(0);
    expect(r.baseDiscount).toBe(1000);
    expect(r.discountByLine).toEqual([1000]);
    expect(r.lines[0].line_tax_total).toBe(0);
  });

  it('cupón 10 % con líneas al 19 % ⇒ impuesto sobre la base descontada', () => {
    const r = apply([line(1000)], 119);
    expect(r.baseDiscount).toBe(100);
    expect(r.tax).toBe(171);
    expect(r.lines[0].taxes[0].tax_amount).toBe(171);
  });

  it('idempotente: una fila ya descontada se reconstruye desde tarifa × base', () => {
    // Impuesto persistido rancio (post-descuento anterior) = 171.
    const r = apply([line(1000, 171)], 119);
    expect(r.tax).toBe(171);
    expect(r.baseDiscount).toBe(100);
  });

  it('sin descuento restituye el impuesto pre-descuento', () => {
    const r = apply([line(1000, 171)], 0);
    expect(r.tax).toBe(190);
    expect(r.baseDiscount).toBe(0);
  });

  /**
   * QUI-1404 — como cajero, quiero modificar una orden, tocar «Actualizar» y
   * cobrar en efectivo el valor exacto de la pantalla (precio final × unidades).
   */
  describe('QUI-1404 — al actualizar, la orden queda en el total de la pantalla', () => {
    const cents = (n: number) => Math.round(n * 100);
    const tax = (rate: number, is_inclusive: boolean, id = 1) => ({
      id, name: `T${id}`, rate, tax_type: 'iva', is_inclusive,
    });
    /** Guarda la orden y devuelve su total; `stale` = filas ya rebajadas antes. */
    const save = (price: number, units: number, pct: number, rates: any[], stale = false) => {
      const inclusive = rates.some((r) => r.is_inclusive);
      const planned: any = resolveServerLineTax(
        { unit_price: price, final_unit_price: inclusive ? price : undefined, quantity: units },
        rates,
      );
      if (stale) planned.taxes.forEach((t: any) => (t.tax_amount = 1));
      const screenGross = cents(planned.final_unit_price * units) / 100;
      const discount = cents((screenGross * pct) / 100) / 100;
      const r = apply([planned], discount);
      return {
        screen: cents(screenGross - discount) / 100,
        gross: proto.grossOfPlannedLines.call(self, [planned]),
        order: cents(planned.total_price - r.baseDiscount + r.tax) / 100,
        rows: r.lines[0].taxes.reduce((sum: number, t: any) => sum + t.tax_amount, 0),
        ...r,
      };
    };

    it.each([
      [2, 10, 1800], [3, 10, 2700], [4, 10, 3600],
      [2, 0, 2000], [3, 0, 3000], [4, 0, 4000],
    ])('%i × $1.000 con IVA incluido y %i %%: $%i y acepta el efectivo exacto', (units, pct, screen) => {
      for (const stale of [false, true]) {
        const r = save(1000, units, pct, [tax(0.19, true)], stale);
        expect(r.screen).toBe(screen);
        expect(r.order).toBe(screen);
        expect(r.gross).toBe(units * 1000);
        expect(cents(r.rows)).toBe(cents(r.tax));
        if (pct === 0) expect(r.baseDiscount).toBe(0);
        expect(
          normalizePaymentLegs(
            { store_payment_method_id: 1, amount_received: screen } as any,
            r.order,
            { 1: { type: 'cash', display_name: 'Efectivo' } as any },
          ).change,
        ).toBe(0);
      }
    });

    it('cualquier precio, cantidad y tarifa: orden = pantalla', () => {
      const failures: unknown[] = [];
      const sets = [
        [tax(0.19, true)], [tax(0.19, false)], [tax(0.05, true)], [tax(0.08, true)],
        [tax(0.19, true), tax(0.08, true, 2)],
      ];
      sets.forEach((rates, set) => {
        for (let price = 1000; price <= 60000; price += 500) {
          for (const units of [1, 2, 3, 4, 6]) {
            for (const pct of [0, 10, 15]) {
              const r = save(price, units, pct, rates, true);
              if (cents(r.order) !== cents(r.screen)) failures.push({ set, price, units, pct });
            }
          }
        }
      });
      expect(failures).toEqual([]);
    });
  });

  describe('F1 — promoción de producto con tarifas mezcladas', () => {
    // A = 119.000 (IVA 19 %, base 100.000) · B = 100.000 excluido.
    const excluded = (base: number) => ({
      unit_price: base, total_price: base, tax_rate: 0,
      tax_amount_item: 0, final_unit_price: base, line_tax_total: 0,
      taxes: [], source: 'catalog',
    });
    const applySplit = (lines: any[], gross: number, split: any) =>
      proto.applyGrossDiscountToPlannedLines.call(self, lines, gross, split);

    it('escenario A: la promo 10 % sobre A queda sólo en A (base 90.000, IVA 17.100), B intacta', () => {
      const r = applySplit([line(100000), excluded(100000)], 11900, {
        promotionTotal: 11900, promotionByLine: [11900, 0], couponTotal: 0,
      });
      expect(r.discountByLine).toEqual([10000, 0]);
      expect(r.tax).toBe(17100);
      expect(r.lines[0].taxes[0].tax_amount).toBe(17100);
      expect(200000 + r.tax - r.baseDiscount).toBe(207100);
    });

    it('promoción de orden (sin desglose) = reparto histórico por bruto', () => {
      const legacy = apply([line(100000), excluded(100000)], 21900);
      const now = applySplit([line(100000), excluded(100000)], 21900, {
        promotionTotal: 21900, promotionByLine: null, couponTotal: 0,
      });
      expect(now).toEqual(legacy);
      expect(now.tax).toBe(17100);
    });
  });
});
