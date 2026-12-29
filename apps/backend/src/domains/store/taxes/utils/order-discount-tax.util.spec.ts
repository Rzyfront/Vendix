import {
  projectOrderLineDiscount,
  projectOrderLineDiscountsChain,
  applyGrossDiscountRetax,
  distributeAmount,
  preDiscountTaxAmounts,
  resolveGrossDiscountByLine,
  resolveGrossPromotionByLine,
  DiscountableLine,
  GrossDiscountableLine,
} from './order-discount-tax.util';
import { resolveLineTotals } from './tax-inclusive-math.util';

describe('order-discount-tax.util', () => {
  describe('projectOrderLineDiscount — percentage', () => {
    it('cupón 100% deja base 0, impuesto 0 y descuento = base total (repro bug POS Pollo Entero + 1/4 Pollo)', () => {
      const lines: DiscountableLine[] = [
        { base: 59000, taxRows: [{ rate: 0.08, tax_type: 'INC' }], eligible: true },
        { base: 18500, taxRows: [{ rate: 0.08, tax_type: 'INC' }], eligible: true },
      ];
      const result = projectOrderLineDiscount(lines, {
        mode: 'percentage',
        value: 100,
      });

      expect(result.totalBase).toBe(0);
      expect(result.totalTax).toBe(0);
      expect(result.totalBaseDiscount).toBe(77500);
      result.lines.forEach((l) => {
        expect(l.base).toBe(0);
        expect(l.taxTotal).toBe(0);
      });
    });

    it('10% sobre líneas con tarifas mixtas (IVA 19% + INC 8%) recalcula impuesto por línea sobre base descontada', () => {
      const lines: DiscountableLine[] = [
        { base: 100000, taxRows: [{ rate: 0.19, tax_type: 'IVA' }], eligible: true },
        { base: 50000, taxRows: [{ rate: 0.08, tax_type: 'INC' }], eligible: true },
      ];
      const result = projectOrderLineDiscount(lines, {
        mode: 'percentage',
        value: 10,
      });

      // Línea 1: base 100000 -> 90000, IVA 19% -> 17100
      expect(result.lines[0].base).toBe(90000);
      expect(result.lines[0].taxTotal).toBe(17100);
      // Línea 2: base 50000 -> 45000, INC 8% -> 3600
      expect(result.lines[1].base).toBe(45000);
      expect(result.lines[1].taxTotal).toBe(3600);

      expect(result.totalBaseDiscount).toBe(15000); // 10% de 150000
      expect(result.totalTax).toBe(20700); // 17100 + 3600
      expect(result.totalBase).toBe(135000);
    });

    it('excluye líneas no elegibles (cupón/promo con alcance restringido)', () => {
      const lines: DiscountableLine[] = [
        { base: 100000, taxRows: [{ rate: 0.19 }], eligible: true },
        { base: 50000, taxRows: [{ rate: 0.19 }], eligible: false },
      ];
      const result = projectOrderLineDiscount(lines, {
        mode: 'percentage',
        value: 50,
      });

      expect(result.lines[0].base).toBe(50000);
      expect(result.lines[1].base).toBe(50000); // sin tocar
      expect(result.lines[1].baseDiscount).toBe(0);
      expect(result.totalBaseDiscount).toBe(50000);
    });
  });

  describe('projectOrderLineDiscount — fixed', () => {
    it('cupón fijo $10.000 se prorratea por BASE (no por bruto) entre líneas elegibles, tope en base elegible', () => {
      const lines: DiscountableLine[] = [
        { base: 30000, taxRows: [{ rate: 0.19 }], eligible: true },
        { base: 70000, taxRows: [{ rate: 0.19 }], eligible: true },
      ];
      const result = projectOrderLineDiscount(lines, {
        mode: 'fixed',
        amount: 10000,
      });

      // proporción 30/100 y 70/100 de 10000
      expect(result.lines[0].baseDiscount).toBe(3000);
      expect(result.lines[1].baseDiscount).toBe(7000);
      expect(result.totalBaseDiscount).toBe(10000);
      expect(result.lines[0].base).toBe(27000);
      expect(result.lines[1].base).toBe(63000);
      expect(result.lines[0].taxTotal).toBe(round(27000 * 0.19));
      expect(result.lines[1].taxTotal).toBe(round(63000 * 0.19));
    });

    it('cupón fijo mayor que la base elegible se topa en la base total (nunca negativo)', () => {
      const lines: DiscountableLine[] = [
        { base: 10000, taxRows: [{ rate: 0.19 }], eligible: true },
      ];
      const result = projectOrderLineDiscount(lines, {
        mode: 'fixed',
        amount: 999999,
      });

      expect(result.totalBaseDiscount).toBe(10000);
      expect(result.totalBase).toBe(0);
      expect(result.totalTax).toBe(0);
    });
  });

  describe('línea con impuesto inclusivo (is_inclusive)', () => {
    it('recalcula igual: la base ya viene "clearada" (sin impuesto), is_inclusive es sólo metadata', () => {
      const lines: DiscountableLine[] = [
        {
          base: 40000,
          taxRows: [{ rate: 0.08, tax_type: 'INC', is_inclusive: true }],
          eligible: true,
        },
      ];
      const result = projectOrderLineDiscount(lines, {
        mode: 'percentage',
        value: 25,
      });

      expect(result.lines[0].base).toBe(30000);
      expect(result.lines[0].taxTotal).toBe(2400);
      expect((result.lines[0].taxes[0] as any).is_inclusive).toBeUndefined(); // amount recomputed, flag not echoed on the amount row (rate/type preserved instead)
      expect(result.lines[0].taxes[0].rate).toBe(0.08);
    });
  });

  describe('projectOrderLineDiscountsChain — promoción + cupón acumulados', () => {
    it('aplica cada descuento sobre la base ya reducida por el anterior y acumula discount_amount total', () => {
      const lines: DiscountableLine[] = [
        { base: 100000, taxRows: [{ rate: 0.19 }], eligible: true },
      ];
      const result = projectOrderLineDiscountsChain(lines, [
        { mode: 'percentage', value: 10 }, // promo: 100000 -> 90000
        { mode: 'fixed', amount: 20000 }, // cupón: 90000 -> 70000
      ]);

      expect(result.totalBase).toBe(70000);
      expect(result.totalBaseDiscount).toBe(30000);
      expect(result.totalTax).toBe(round(70000 * 0.19));
    });

    it('cupón 100% encadenado tras una promoción deja base y total en 0', () => {
      const lines: DiscountableLine[] = [
        { base: 59000, taxRows: [{ rate: 0.08 }], eligible: true },
        { base: 18500, taxRows: [{ rate: 0.08 }], eligible: true },
      ];
      const result = projectOrderLineDiscountsChain(lines, [
        { mode: 'percentage', value: 5 },
        { mode: 'percentage', value: 100 },
      ]);

      expect(result.totalBase).toBe(0);
      expect(result.totalTax).toBe(0);
      expect(result.totalBaseDiscount).toBe(77500);
    });
  });
});

describe('applyGrossDiscountRetax — POS (descuento por línea ya en bruto)', () => {
  it('repro exacto del bug reportado: Pollo Entero + 1/4 Pollo + cupón 100% ⇒ impuesto 0, descuento base-only 77.500, total 0', () => {
    const lines: GrossDiscountableLine[] = [
      { base: 59000, grossOriginal: 63720, taxRows: [{ rate: 0.08, tax_type: 'INC' }] },
      { base: 18500, grossOriginal: 19980, taxRows: [{ rate: 0.08, tax_type: 'INC' }] },
    ];
    // Cupón 100% capado al bruto restante (83.700), prorrateado por bruto.
    const couponShare = distributeAmount(83700, lines.map((l) => l.grossOriginal));
    const result = applyGrossDiscountRetax(lines, couponShare);

    expect(result.totalBase).toBe(0);
    expect(result.totalTax).toBe(0);
    expect(result.totalBaseDiscount).toBe(77500);

    const subtotal = 77500; // orders.subtotal_amount, sin cambios (pre-descuento)
    const grandTotal = Math.max(
      0,
      subtotal + result.totalTax - result.totalBaseDiscount,
    );
    expect(grandTotal).toBe(0);
  });

  it('10% de descuento (bruto) sobre tarifa uniforme reproduce EXACTO el 10% sobre base + retax (identidad fracción bruto ≡ fracción base)', () => {
    const lines: GrossDiscountableLine[] = [
      { base: 59000, grossOriginal: 63720, taxRows: [{ rate: 0.08 }] },
      { base: 18500, grossOriginal: 19980, taxRows: [{ rate: 0.08 }] },
    ];
    const grossDiscountByLine = distributeAmount(8370, lines.map((l) => l.grossOriginal)); // 10% de 83700
    const result = applyGrossDiscountRetax(lines, grossDiscountByLine);

    expect(result.totalBase).toBe(69750); // 90% de 77500
    expect(result.totalTax).toBe(5580); // 8% de 69750
    expect(result.totalBaseDiscount).toBe(7750); // 10% de 77500 (BASE-only)

    const subtotal = 77500;
    const grandTotal = subtotal + result.totalTax - result.totalBaseDiscount;
    expect(grandTotal).toBe(75330); // 90% de 83700 — coincide con el bruto esperado
  });

  it('descuento sólo elegible en una línea (promoción con alcance de producto) no toca la otra', () => {
    const lines: GrossDiscountableLine[] = [
      { base: 100000, grossOriginal: 119000, taxRows: [{ rate: 0.19 }] },
      { base: 50000, grossOriginal: 59500, taxRows: [{ rate: 0.19 }] },
    ];
    // Sólo la línea 0 tiene descuento (promoción con scope=product); línea 1 en 0.
    const result = applyGrossDiscountRetax(lines, [23800, 0]); // 20% del bruto de la línea 0

    expect(result.lines[0].base).toBe(80000);
    expect(result.lines[0].taxTotal).toBe(15200);
    expect(result.lines[1].base).toBe(50000); // intacta
    expect(result.lines[1].taxTotal).toBe(9500); // 19% sin tocar
  });
});

describe('applyGrossDiscountRetax — cierre a centavo contra el bruto del cliente', () => {
  const lines: GrossDiscountableLine[] = [
    { base: 49579.83, grossOriginal: 59000, taxRows: [{ rate: 0.19 }] },
    { base: 15546.22, grossOriginal: 18500, taxRows: [{ rate: 0.19 }] },
    { base: 8403.36, grossOriginal: 10000, taxRows: [{ rate: 0.19 }] },
  ];

  it('59.000 / 18.500 / 10.000 con cupón 10%: total 78.750,00 (antes 78.749,99), el residuo va al descuento de la línea mayor', () => {
    const grossDiscountByLine = distributeAmount(
      8750,
      lines.map((l) => l.grossOriginal),
    );
    const result = applyGrossDiscountRetax(lines, grossDiscountByLine);

    expect(
      Math.round((result.totalBase + result.totalTax) * 100) / 100,
    ).toBe(78750);
    // Impuesto sigue siendo base × tarifa por línea (aritmética DIAN).
    result.lines.forEach((l) =>
      expect(l.taxTotal).toBe(Math.round(l.base * 0.19 * 100) / 100),
    );
    // Las líneas menores conservan su reparto proporcional; sólo la mayor absorbe.
    expect(result.lines[1].base).toBe(13991.6);
    expect(result.lines[2].base).toBe(7563.02);
    expect(result.lines[0].base).not.toBe(44621.85);
  });

  it('QUI-1404: $1.000 con IVA incluido y 15 % cierra en $850, no en $850,01', () => {
    const result = applyGrossDiscountRetax(
      [{ base: 840.34, grossOriginal: 1000, taxRows: [{ rate: 0.19 }] }],
      [150],
    );
    expect(result).toMatchObject({ totalBase: 714.29, totalBaseDiscount: 126.05, totalTax: 135.71 });
  });

  it('QUI-1404: siempre cierra contra bruto − descuento, con el impuesto a 1 ¢ como máximo', () => {
    const cents = (n: number) => Math.round(n * 100);
    const failures: unknown[] = [];
    for (const rates of [[0.19], [0.05], [0.08], [0.19, 0.08]]) {
      for (let price = 1000; price <= 60000; price += 700) {
        for (const pct of [5, 10, 15, 35, 50]) {
          for (const units of [1, 3]) {
            const unit = resolveLineTotals(price, rates.map((rate) => ({ rate, is_inclusive: true })));
            const taxed = cents(unit.base * units) / 100;
            const tax = unit.taxes.reduce((sum, row) => sum + cents(row.amount * units) / 100, 0);
            const lines = [
              { base: taxed, grossOriginal: cents(taxed + tax) / 100, taxRows: rates.map((rate) => ({ rate })) },
              { base: 5000, grossOriginal: 5000, taxRows: [] },
            ];
            const discount = cents((lines[0].grossOriginal * pct) / 100) / 100;
            const result = applyGrossDiscountRetax(lines, [discount, 0]);
            const closes =
              cents(result.totalBase + result.totalTax) ===
              cents(lines[0].grossOriginal + 5000 - discount);
            const nearRate = result.lines[0].taxes.every(
              (row) => Math.abs(cents(row.amount) - cents(result.lines[0].base * row.rate)) <= 1,
            );
            if (!closes || !nearRate) failures.push({ rates, price, pct, units });
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

describe('QUI-1404: con un producto gratis, el centavo lo absorbe otra línea', () => {
  it('2 × $41.400 gratis, 4 × $3.500 y 5 × $2.700 con cupón del 10 %: $24.750', () => {
    const lines: GrossDiscountableLine[] = [[41400, 2], [3500, 4], [2700, 5]].map(([price, units]) => {
      const unit = resolveLineTotals(price, [{ rate: 0.19, is_inclusive: true }]);
      return {
        base: Math.round(unit.base * units * 100) / 100,
        grossOriginal: price * units,
        taxRows: [{ rate: 0.19 }],
      };
    });
    const result = applyGrossDiscountRetax(lines, [82800, 1400, 1350]);
    expect(Math.round((result.totalBase + result.totalTax) * 100)).toBe(2475000);
    expect(result.lines[0]).toMatchObject({ base: 0, taxTotal: 0 });
    result.lines.forEach((line) =>
      expect(line.taxTotal).toBe(Math.round(line.base * 0.19 * 100) / 100),
    );
  });
});

describe('preDiscountTaxAmounts (QUI-1404)', () => {
  const iva = { tax_rate: '0.19', tax_amount: '1' };

  it('usa el impuesto de una unidad por las unidades, por escala o por peso', () => {
    const price = { unit_price: '840.34', final_unit_price: '1000' };
    expect(preDiscountTaxAmounts({ ...price, total_price: '2521.02' }, [iva])).toEqual([478.98]);
    // 0,333 kg: base 279,83 e impuesto 53,17.
    expect(preDiscountTaxAmounts({ ...price, total_price: '279.83' }, [iva])).toEqual([53.17]);
  });

  it('sin precio final, o si no corresponde a la tarifa, queda tarifa × base', () => {
    const base = { unit_price: 840.34, total_price: 2521.02 };
    expect(preDiscountTaxAmounts(base, [iva])).toEqual([478.99]);
    expect(preDiscountTaxAmounts({ ...base, final_unit_price: 5000 }, [iva])).toEqual([478.99]);
  });

  it('una fila guardada sin tarifa conserva su monto', () => {
    expect(
      preDiscountTaxAmounts(
        { unit_price: 1000, final_unit_price: 1190, total_price: 3000 },
        [{ tax_rate: 0, tax_amount: 570 }],
      ),
    ).toEqual([570]);
  });
});

describe('distributeAmount', () => {
  it('cuadra exacto a centavo aunque la proporción no sea exacta', () => {
    const result = distributeAmount(100, [1, 1, 1]);
    expect(result.reduce((a, b) => a + b, 0)).toBe(100);
  });

  it('devuelve ceros cuando el monto es 0', () => {
    expect(distributeAmount(0, [10, 20])).toEqual([0, 0]);
  });
});

describe('resolveGrossDiscountByLine — F1: la promoción va sólo a sus líneas', () => {
  // A = 119.000 (IVA 19 % incluido, base 100.000) · B = 100.000 (excluido).
  const lines: GrossDiscountableLine[] = [
    { base: 100000, grossOriginal: 119000, taxRows: [{ rate: 0.19 }] },
    { base: 100000, grossOriginal: 100000, taxRows: [] },
  ];
  const gross = lines.map((l) => l.grossOriginal);

  it('escenario A: promo 10 % de producto sobre A ⇒ A base 90.000 / IVA 17.100, B intacta, total 207.100', () => {
    const byLine = resolveGrossDiscountByLine(gross, {
      promotionTotal: 11900,
      promotionByLine: [11900, 0],
      couponTotal: 0,
    });
    expect(byLine).toEqual([11900, 0]);
    const result = applyGrossDiscountRetax(lines, byLine);
    expect(result.lines[0]).toMatchObject({ base: 90000, baseDiscount: 10000, taxTotal: 17100 });
    expect(result.lines[1]).toMatchObject({ base: 100000, baseDiscount: 0, taxTotal: 0 });
    expect(result.totalTax).toBe(17100);
    expect(round(result.totalBase + result.totalTax)).toBe(207100);
  });

  it('escenario B: promo 10 % de producto sobre B (excluido) ⇒ IVA 19.000 completo, total 209.000', () => {
    const byLine = resolveGrossDiscountByLine(gross, {
      promotionTotal: 10000,
      promotionByLine: [0, 10000],
      couponTotal: 0,
    });
    const result = applyGrossDiscountRetax(lines, byLine);
    expect(result.lines[0]).toMatchObject({ base: 100000, baseDiscount: 0, taxTotal: 19000 });
    expect(result.lines[1]).toMatchObject({ base: 90000, baseDiscount: 10000, taxTotal: 0 });
    expect(result.totalTax).toBe(19000);
    expect(round(result.totalBase + result.totalTax)).toBe(209000);
  });

  it('sin desglose (promoción de ORDEN) es idéntico al reparto histórico por bruto', () => {
    const split = { promotionTotal: 11900, promotionByLine: null, couponTotal: 5000 };
    expect(resolveGrossDiscountByLine(gross, split)).toEqual(
      distributeAmount(16900, gross),
    );
    // Promo de orden 10 % con tarifas mezcladas: mismo IVA que hoy.
    const today = applyGrossDiscountRetax(lines, distributeAmount(21900, gross));
    const now = applyGrossDiscountRetax(
      lines,
      resolveGrossDiscountByLine(gross, { promotionTotal: 21900, promotionByLine: null, couponTotal: 0 }),
    );
    expect(now).toEqual(today);
    expect(now.totalTax).toBe(17100);
  });

  it('promo de producto + cupón: el cupón se reparte sobre el bruto remanente de TODAS las líneas', () => {
    // Promo 11.900 sobre A; cupón 20.710 (10 % del remanente 207.100).
    const byLine = resolveGrossDiscountByLine(gross, {
      promotionTotal: 11900,
      promotionByLine: [11900, 0],
      couponTotal: 20710,
    });
    // Remanente A 107.100 · B 100.000 ⇒ cupón A 10.710 · B 10.000.
    expect(byLine).toEqual([22610, 10000]);
    const result = applyGrossDiscountRetax(lines, byLine);
    expect(result.lines[0]).toMatchObject({ base: 81000, taxTotal: 15390 });
    expect(result.lines[1]).toMatchObject({ base: 90000, taxTotal: 0 });
    expect(round(result.totalBase + result.totalTax)).toBe(186390);
  });

  it('cierra contra el total del motor: Σ líneas = promoción + cupón aun con tope o centavos sueltos', () => {
    // El motor dice 100,01 pero la línea sólo reporta 100: el centavo va a la
    // línea promocionada, nunca a la que no tiene promoción.
    const byLine = resolveGrossDiscountByLine([500, 300], {
      promotionTotal: 100.01,
      promotionByLine: [100, 0],
      couponTotal: 0,
    });
    expect(byLine).toEqual([100.01, 0]);
    // Línea topada a su bruto: lo que sobra va al resto por bruto remanente.
    const capped = resolveGrossDiscountByLine([50, 300], {
      promotionTotal: 60,
      promotionByLine: [60, 0],
      couponTotal: 0,
    });
    expect(capped).toEqual([50, 10]);
    // Desglose de otro largo ⇒ reparto histórico.
    expect(
      resolveGrossDiscountByLine([100, 100], {
        promotionTotal: 10,
        promotionByLine: [10],
        couponTotal: 0,
      }),
    ).toEqual([5, 5]);
  });
});

function round(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * QUI-1492 — copia congelada del reparto anterior (`origin/develop` 21f86edfb5).
 * No se actualiza: prueba que ningún cupón o promoción actual cambia un centavo.
 */
function frozenDistributeCents(targetCents: number, weights: number[]): number[] {
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  if (totalWeight <= 0 || targetCents <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (targetCents * w) / totalWeight);
  const result = raw.map((r) => Math.floor(r));
  let remaining = targetCents - result.reduce((a, b) => a + b, 0);
  const order = raw
    .map((r, i) => ({ i, frac: r - result[i], w: weights[i] }))
    .sort((a, b) => b.frac - a.frac || b.w - a.w);
  for (let k = 0; k < order.length && remaining > 0; k++, remaining--) result[order[k].i] += 1;
  return result;
}
function frozenDiscountByLine(
  gross: number[],
  split: { promotionTotal: number; promotionByLine: number[] | null; couponTotal: number },
): number[] {
  const amount = (total: number, weights: number[]) =>
    frozenDistributeCents(Math.round((total + Number.EPSILON) * 100), weights).map((c) => round(c / 100));
  const { promotionTotal, couponTotal, promotionByLine: byLine } = split;
  if (!byLine || byLine.length !== gross.length) {
    const total = round(promotionTotal + couponTotal);
    return total > 0 ? amount(total, gross) : gross.map(() => 0);
  }
  const promo = gross.map((g, i) => round(Math.min(g, Math.max(0, byLine[i] || 0))));
  const leftover = Math.round((promotionTotal - promo.reduce((s, v) => s + v, 0)) * 100);
  if (leftover > 0) {
    const extra = frozenDistributeCents(leftover, gross.map((g, i) => (promo[i] > 0 ? Math.max(0, g - promo[i]) : 0)));
    const placed = extra.reduce((s, v) => s + v, 0);
    const rest = placed < leftover
      ? frozenDistributeCents(leftover - placed, gross.map((g, i) => Math.max(0, g - promo[i] - extra[i] / 100)))
      : gross.map(() => 0);
    gross.forEach((_, i) => (promo[i] = round(promo[i] + (extra[i] + rest[i]) / 100)));
  } else if (leftover < 0) {
    let excess = -leftover;
    for (const { i } of promo.map((v, i) => ({ i, v })).sort((a, b) => b.v - a.v)) {
      if (excess <= 0) break;
      const take = Math.min(excess, Math.round(promo[i] * 100));
      promo[i] = round(promo[i] - take / 100);
      excess -= take;
    }
  }
  const coupon = couponTotal > 0
    ? amount(couponTotal, gross.map((g, i) => Math.max(0, g - promo[i])))
    : gross.map(() => 0);
  return gross.map((_, i) => round(promo[i] + coupon[i]));
}

describe('couponByLine — el cupón que va a su producto (QUI-1492)', () => {
  const cents = (n: number) => Math.round(n * 100);
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  const RATES = [[], [0.19], [0.05], [0.08], [0.19, 0.08]];

  /** Ventas con semilla fija: tarifas mixtas, incluidas y sumadas, promoción por línea o de toda la orden. */
  function* sales(count: number) {
    let seed = 1492;
    const next = (max: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % max;
    };
    for (let n = 0; n < count; n++) {
      const lines: GrossDiscountableLine[] = Array.from({ length: 1 + next(6) }, () => {
        const rates = RATES[next(RATES.length)];
        const is_inclusive = next(2) === 1;
        const units = 1 + next(4);
        const unit = resolveLineTotals((100 + next(5_000_000)) / 100, rates.map((rate) => ({ rate, is_inclusive })));
        const base = round(unit.base * units);
        const tax = sum(unit.taxes.map((row) => round(row.amount * units)));
        return { base, grossOriginal: round(base + tax), taxRows: rates.map((rate) => ({ rate, is_inclusive })) };
      });
      const gross = lines.map((l) => l.grossOriginal);
      const mode = ['line', 'order', 'none'][next(3)];
      const raw = gross.map((g) => (mode === 'line' && next(2) === 0 ? 0 : round((g * next(101)) / 100)));
      // A veces el total del motor no cuadra con sus líneas por unos centavos.
      const drift = mode === 'line' && sum(raw) > 1 ? (next(7) - 3) / 100 : 0;
      const promotionTotal = mode === 'none' ? 0 : Math.min(round(sum(gross)), Math.max(0, round(sum(raw) + drift)));
      yield {
        n, lines, gross, promotionTotal, next,
        promotionByLine: mode === 'line' ? raw : null,
        couponTotal: round(((sum(gross) - promotionTotal) * next(101)) / 100),
      };
    }
  }

  it('sin `couponByLine`, 6.000 ventas dan lo mismo que hoy, al centavo', () => {
    let count = 0;
    for (const { n, lines, gross, promotionTotal, promotionByLine, couponTotal } of sales(6000)) {
      const split = { promotionTotal, promotionByLine, couponTotal };
      const before = frozenDiscountByLine(gross, split);
      for (const now of [split, { ...split, couponByLine: null }, { ...split, couponByLine: gross.map(() => 0) }]) {
        const byLine = resolveGrossDiscountByLine(gross, now);
        if (JSON.stringify(byLine) !== JSON.stringify(before)) {
          throw new Error(`venta ${n}: ${JSON.stringify({ gross, now, byLine, before })}`);
        }
      }
      expect(applyGrossDiscountRetax(lines, resolveGrossDiscountByLine(gross, split))).toEqual(
        applyGrossDiscountRetax(lines, before),
      );
      count++;
    }
    expect(count).toBe(6000);
  });

  it('6.000 ventas con cupón por línea: cierra al centavo, ninguna línea pasa su valor y las demás no se tocan', () => {
    let checked = 0;
    for (const { n, lines, gross, promotionTotal, promotionByLine, next } of sales(6000)) {
      const promo = resolveGrossPromotionByLine(gross, { promotionTotal, promotionByLine });
      const target = next(gross.length);
      const wanted = gross.map((g, i) => (i === target || next(4) === 0 ? round((g * next(131)) / 100) : 0));
      // Sin nada para ningún producto no hay cupón por línea: es el caso de arriba.
      if (!wanted.some((w) => w > 0)) continue;
      checked++;
      const capped = wanted.map((w, i) => round(Math.min(w, Math.max(0, gross[i] - promo[i]))));
      const couponTotal = round(sum(capped));
      const byLine = resolveGrossDiscountByLine(gross, { promotionTotal, promotionByLine, couponTotal, couponByLine: wanted });
      const errors: string[] = [];
      if (couponTotal > 0) {
        gross.forEach((_, i) => {
          if (cents(byLine[i]) !== cents(promo[i]) + cents(capped[i])) errors.push(`línea ${i}`);
        });
      }
      if (gross.some((g, i) => cents(byLine[i]) > cents(g))) errors.push('pasa su valor');
      if (cents(sum(byLine)) !== cents(promotionTotal) + cents(couponTotal)) errors.push('no cierra');
      const { totalBase, totalTax, lines: after } = applyGrossDiscountRetax(lines, byLine, {
        keepUntouchedTax: true,
      });
      after.forEach((line, i) => {
        const rows = round(sum(line.taxes.map((t) => t.amount)));
        if (rows !== line.taxTotal || line.taxTotal < 0) errors.push(`filas ${i}`);
        const own = round(lines[i].grossOriginal - lines[i].base);
        if (!(byLine[i] > 0) && (line.base !== lines[i].base || line.taxTotal !== own)) errors.push(`tocó ${i}`);
      });
      if (cents(totalBase + totalTax) !== cents(sum(gross)) - cents(sum(byLine))) errors.push('impuesto');
      if (errors.length) throw new Error(`venta ${n}: ${errors.join(', ')} ${JSON.stringify({ gross, promo, wanted, byLine })}`);
    }
    expect(checked).toBeGreaterThan(5000);
  });

  const burger = { base: 20370.37, grossOriginal: 22000, taxRows: [{ rate: 0.08, tax_type: 'inc' }] };
  const soda = { base: 6722.69, grossOriginal: 8000, taxRows: [{ rate: 0.19, tax_type: 'iva' }] };
  const lemonade = { base: 7407.41, grossOriginal: 8000, taxRows: [{ rate: 0.08, tax_type: 'inc' }] };

  it('hamburguesa de regalo y gaseosa: INC 0 e IVA $1.277,31; repartido entre todo serían $775,18', () => {
    const split = { promotionTotal: 0, promotionByLine: null, couponTotal: 22000 };
    const own = applyGrossDiscountRetax(
      [burger, soda],
      resolveGrossDiscountByLine([22000, 8000], { ...split, couponByLine: [22000, 0] }),
    );
    expect(own.lines.map((l) => l.taxTotal)).toEqual([0, 1277.31]);
    expect(round(own.totalBase + own.totalTax)).toBe(8000);
    const spread = applyGrossDiscountRetax([burger, soda], resolveGrossDiscountByLine([22000, 8000], split));
    expect(spread.totalTax).toBe(775.18);
  });

  it.each([
    ['20 % en la hamburguesa', { promotionTotal: 4400, promotionByLine: [4400, 0] }, 17600, 8000],
    ['10 % de toda la orden', { promotionTotal: 3000, promotionByLine: null }, 19800, 7200],
  ])('%s y premio de $22.000: descuenta hasta lo que queda', (_name, promotion, coupon, paid) => {
    // Aunque pidan $22.000, lo que no cabe en la hamburguesa no baja la limonada.
    for (const couponTotal of [coupon, 22000]) {
      const byLine = resolveGrossDiscountByLine([22000, 8000], { ...promotion, couponTotal, couponByLine: [22000, 0] });
      expect(round(sum(byLine))).toBe(promotion.promotionTotal + coupon);
      const { totalBase, totalTax } = applyGrossDiscountRetax([burger, lemonade], byLine);
      expect(round(totalBase + totalTax)).toBe(paid);
    }
  });

  it('el total manda: completa en las líneas del cupón, recorta si sobra y solo pasa centavos a las demás', () => {
    const split = { promotionTotal: 0, promotionByLine: null };
    const by = (couponTotal: number, couponByLine: number[]) =>
      resolveGrossDiscountByLine([100, 50, 30], { ...split, couponTotal, couponByLine });
    expect(by(60, [40, 10, 0])).toEqual([46, 14, 0]);
    expect(by(30, [40, 10, 0])).toEqual([20, 10, 0]);
    expect(by(100.01, [100, 0, 0])).toEqual([100, 0.01, 0]);
    expect(by(130, [100, 0, 0])).toEqual([100, 0, 0]);
    // De otro largo no sirve: reparto de siempre.
    expect(by(18, [18])).toEqual([10, 5, 3]);
  });
});
