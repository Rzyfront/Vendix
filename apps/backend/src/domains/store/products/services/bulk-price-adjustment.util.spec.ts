import { Prisma } from '@prisma/client';
import {
  applyPriceAdjustment,
  BULK_ADJUSTABLE_PRICE_FIELDS,
  PriceAdjustmentOp,
} from './bulk-price-adjustment.util';

const dec = (v: Prisma.Decimal) => v.toFixed(2);

describe('applyPriceAdjustment (QUI-754)', () => {
  it('+10 % sobre 1.000 deja 1.100', () => {
    const r = applyPriceAdjustment(1000, {
      op: PriceAdjustmentOp.INCREASE_PCT,
      value: 10,
    });
    expect(dec(r.next)).toBe('1100.00');
    expect(r.clamped).toBe(false);
  });

  it('-20 % sobre 1.000 deja 800', () => {
    const r = applyPriceAdjustment(1000, {
      op: PriceAdjustmentOp.DECREASE_PCT,
      value: 20,
    });
    expect(dec(r.next)).toBe('800.00');
  });

  it('+monto suma y -monto resta', () => {
    expect(
      dec(
        applyPriceAdjustment(1000, {
          op: PriceAdjustmentOp.INCREASE_AMOUNT,
          value: 250.5,
        }).next,
      ),
    ).toBe('1250.50');
    expect(
      dec(
        applyPriceAdjustment(1000, {
          op: PriceAdjustmentOp.DECREASE_AMOUNT,
          value: 0.1,
        }).next,
      ),
    ).toBe('999.90');
  });

  it('calcula con Decimal, sin coma flotante (0.1 + 0.2)', () => {
    const r = applyPriceAdjustment('0.1', {
      op: PriceAdjustmentOp.INCREASE_AMOUNT,
      value: 0.2,
    });
    expect(r.next.toString()).toBe('0.3');
  });

  it('acepta el Decimal de Prisma como valor actual', () => {
    const r = applyPriceAdjustment(new Prisma.Decimal('12347.52'), {
      op: PriceAdjustmentOp.INCREASE_PCT,
      value: 8,
    });
    // 12347.52 * 1.08 = 13335.3216 → 2 decimales
    expect(dec(r.next)).toBe('13335.32');
  });

  it('redondea al múltiplo indicado (unidad, centena, N), al más cercano', () => {
    const base = { op: PriceAdjustmentOp.INCREASE_PCT, value: 8 } as const;
    expect(dec(applyPriceAdjustment(11433, { ...base, round_to: 1 }).next)).toBe(
      '12348.00',
    ); // 12347.64
    expect(
      dec(applyPriceAdjustment(11433, { ...base, round_to: 100 }).next),
    ).toBe('12300.00');
    expect(dec(applyPriceAdjustment(11433, { ...base, round_to: 50 }).next)).toBe(
      '12350.00',
    );
  });

  it('el medio exacto redondea hacia arriba', () => {
    const r = applyPriceAdjustment(1000, {
      op: PriceAdjustmentOp.INCREASE_AMOUNT,
      value: 50,
      round_to: 100,
    });
    expect(dec(r.next)).toBe('1100.00');
  });

  it('piso en cero: -20 % sobre 0 queda en 0 sin marcar corte', () => {
    const r = applyPriceAdjustment(0, {
      op: PriceAdjustmentOp.DECREASE_PCT,
      value: 20,
    });
    expect(dec(r.next)).toBe('0.00');
    expect(r.clamped).toBe(false);
  });

  it('piso en cero: un monto mayor que el precio se corta en 0 y lo marca', () => {
    const r = applyPriceAdjustment(500, {
      op: PriceAdjustmentOp.DECREASE_AMOUNT,
      value: 800,
    });
    expect(dec(r.next)).toBe('0.00');
    expect(r.clamped).toBe(true);
  });

  it('piso en cero: un porcentaje mayor a 100 se corta en 0 y lo marca', () => {
    const r = applyPriceAdjustment(500, {
      op: PriceAdjustmentOp.DECREASE_PCT,
      value: 150,
    });
    expect(dec(r.next)).toBe('0.00');
    expect(r.clamped).toBe(true);
  });

  // Regresión review #1482 (b): el piso va ANTES del redondeo.
  it('piso en cero: 10 − 50 con redondeo a 100 queda en 0 y lo marca', () => {
    const r = applyPriceAdjustment(10, {
      op: PriceAdjustmentOp.DECREASE_AMOUNT,
      value: 50,
      round_to: 100,
    });
    expect(dec(r.next)).toBe('0.00');
    expect(r.clamped).toBe(true);
  });

  it('piso en cero: 0,01 − 140 % queda en 0 y lo marca', () => {
    const r = applyPriceAdjustment(0.01, {
      op: PriceAdjustmentOp.DECREASE_PCT,
      value: 140,
    });
    expect(dec(r.next)).toBe('0.00');
    expect(r.clamped).toBe(true);
  });

  // Review #1482 r2 P2-2: no es un corte por negativo, pero se señala aparte.
  it('un positivo pequeño que el redondeo deja en 0 no es corte pero sí roundedToZero', () => {
    const r = applyPriceAdjustment(30, {
      op: PriceAdjustmentOp.INCREASE_AMOUNT,
      value: 10,
      round_to: 100,
    });
    expect(dec(r.next)).toBe('0.00');
    expect(r.clamped).toBe(false);
    expect(r.roundedToZero).toBe(true);
  });

  it('roundedToZero solo cuando antes del redondeo era > 0', () => {
    // Ya era 0 antes del redondeo (−100 % sobre 40): no es culpa del redondeo.
    expect(
      applyPriceAdjustment(40, {
        op: PriceAdjustmentOp.DECREASE_PCT,
        value: 100,
        round_to: 100,
      }).roundedToZero,
    ).toBe(false);
    // Corte por negativo: lo avisa `clamped`, no `roundedToZero`.
    expect(
      applyPriceAdjustment(10, {
        op: PriceAdjustmentOp.DECREASE_AMOUNT,
        value: 50,
        round_to: 100,
      }).roundedToZero,
    ).toBe(false);
    // Redondeo que no llega a 0.
    expect(
      applyPriceAdjustment(60, {
        op: PriceAdjustmentOp.INCREASE_AMOUNT,
        value: 10,
        round_to: 100,
      }).roundedToZero,
    ).toBe(false);
  });

  // Review #1482 r3 P2-1: un positivo que el ajuste deja en 0 exacto se marca.
  it('Bajar 100 % o Bajar monto igual al precio deja 0 y marca zeroed', () => {
    const pct = applyPriceAdjustment(1000, {
      op: PriceAdjustmentOp.DECREASE_PCT,
      value: 100,
    });
    expect(dec(pct.next)).toBe('0.00');
    expect(pct.zeroed).toBe(true);
    expect(pct.clamped).toBe(false);
    expect(pct.roundedToZero).toBe(false);

    const amount = applyPriceAdjustment(1000, {
      op: PriceAdjustmentOp.DECREASE_AMOUNT,
      value: 1000,
      round_to: 100,
    });
    expect(dec(amount.next)).toBe('0.00');
    expect(amount.zeroed).toBe(true);
  });

  it('zeroed no se marca si ya era 0, si hubo corte o si lo hizo el redondeo', () => {
    expect(
      applyPriceAdjustment(0, { op: PriceAdjustmentOp.DECREASE_PCT, value: 100 })
        .zeroed,
    ).toBe(false);
    expect(
      applyPriceAdjustment(500, {
        op: PriceAdjustmentOp.DECREASE_AMOUNT,
        value: 800,
      }).zeroed,
    ).toBe(false);
    expect(
      applyPriceAdjustment(30, {
        op: PriceAdjustmentOp.INCREASE_AMOUNT,
        value: 10,
        round_to: 100,
      }).zeroed,
    ).toBe(false);
  });

  it('declara exactamente los cuatro campos habilitados', () => {
    expect([...BULK_ADJUSTABLE_PRICE_FIELDS]).toEqual([
      'base_price',
      'cost_price',
      'sale_price',
      'profit_margin',
    ]);
  });
});
