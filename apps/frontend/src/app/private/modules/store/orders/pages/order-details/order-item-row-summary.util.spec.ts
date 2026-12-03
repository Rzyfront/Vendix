import {
  buildOrderItemDetailSummary,
  buildOrderItemPriceHint,
  buildOrderItemPriceLines,
  buildOrderItemFallbackChip,
  resolveOrderItemBookings,
} from './order-item-row-summary.util';

const fmt = (n: number) => `$${n}`;

describe('buildOrderItemDetailSummary', () => {
  it('returns null when the line has no extra detail', () => {
    expect(buildOrderItemDetailSummary({ attributes: [] })).toBeNull();
  });

  it('counts variant options as «N opciones» and lists them in the hint', () => {
    const summary = buildOrderItemDetailSummary({
      attributes: [
        { name: 'Tamaño', value: 'Familiar' },
        { name: 'Término', value: 'Tres cuartos' },
        { name: '', value: 'Sin hielo' },
      ],
    });
    expect(summary).toEqual({
      label: '3 opciones',
      hint: 'Tamaño: Familiar · Término: Tres cuartos · Sin hielo',
    });
  });

  it('uses the singular for one option', () => {
    expect(
      buildOrderItemDetailSummary({ attributes: [{ name: 'Tamaño', value: 'Grande' }] })?.label,
    ).toBe('1 opción');
  });

  it('switches to «N detalles» when promo, tariff or package join the options', () => {
    const summary = buildOrderItemDetailSummary({
      attributes: [{ name: 'Tamaño', value: 'Familiar' }],
      promotion: '2x1 miércoles',
      priceTier: 'Mayorista',
      packageStock: 'Descontó 6 unid. de stock (paquete x 6)',
    });
    expect(summary).toEqual({
      label: '4 detalles',
      hint: 'Tamaño: Familiar · Promoción: 2x1 miércoles · Tarifa: Mayorista · Descontó 6 unid. de stock (paquete x 6)',
    });
  });

  it('uses the singular for one non-option detail', () => {
    expect(buildOrderItemDetailSummary({ attributes: [], priceTier: 'Mayorista' })?.label).toBe(
      '1 detalle',
    );
  });
});

describe('buildOrderItemPriceHint', () => {
  it('says «Sin impuesto» for a line without taxes nor discount', () => {
    expect(
      buildOrderItemPriceHint({ base: 6500, discount: 0, taxes: [], tax_total: 0, total: 6500 }, fmt),
    ).toBe('Sin impuesto');
  });

  it('lists base, discount, each tax and the price before the promo', () => {
    expect(
      buildOrderItemPriceHint(
        {
          base: 148148,
          discount: 20000,
          taxes: [{ name: 'Imp. 8%', rate: 8, tax_type: 'INC', amount: 11852 }],
          tax_total: 11852,
          total: 140000,
          total_before_discount: 180000,
        },
        fmt,
      ),
    ).toBe('Antes: $180000 · Base: $148148 · Descuento: -$20000 · Imp. 8%: $11852');
  });

  it('falls back to quantity x unit price without a breakdown', () => {
    expect(buildOrderItemPriceHint(null, fmt, { quantity: '2', unitPrice: 5000 })).toBe('2 x $5000');
  });
});

describe('buildOrderItemPriceLines', () => {
  const line = (taxes: { name: string; amount: number }[], discount = 0) => ({
    base: 200000,
    discount,
    taxes: taxes.map((t) => ({ ...t, rate: null, tax_type: null })),
    tax_total: taxes.reduce((s, t) => s + t.amount, 0),
    total: 200000 - discount + taxes.reduce((s, t) => s + t.amount, 0),
  });

  it('shows only «Sin impuesto» for a line without taxes nor discount', () => {
    expect(buildOrderItemPriceLines(line([]), fmt)).toEqual(['Sin impuesto']);
  });

  it('shows base and the single tax with its name, as in the mobile design', () => {
    expect(buildOrderItemPriceLines(line([{ name: 'Imp. 8%', amount: 16000 }]), fmt)).toEqual([
      'Base $200000',
      'Imp. 8% $16000',
    ]);
  });

  it('adds up several taxes into one «Imp.» line (detail stays in the tooltip)', () => {
    expect(
      buildOrderItemPriceLines(
        line([
          { name: 'IVA 19%', amount: 38000 },
          { name: 'Bolsa', amount: 66 },
        ]),
        fmt,
      ),
    ).toEqual(['Base $200000', 'Imp. $38066']);
  });

  it('shows the discount when there is no tax', () => {
    expect(buildOrderItemPriceLines(line([], 20000), fmt)).toEqual(['Base $200000', 'Desc. -$20000']);
  });

  it('never returns more than two lines', () => {
    expect(buildOrderItemPriceLines(line([{ name: 'Imp. 8%', amount: 16000 }], 20000), fmt).length).toBe(2);
  });

  it('falls back to quantity x unit price without a breakdown', () => {
    expect(buildOrderItemPriceLines(null, fmt, { quantity: '2', unitPrice: 5000 })).toEqual(['2 x $5000']);
  });
});

describe('buildOrderItemFallbackChip', () => {
  const fmtDate = (d: string) => `D(${d})`;

  it('shows the appointment date and time when the line has a booking', () => {
    const chip = buildOrderItemFallbackChip(
      { date: '2026-12-05', start_time: '10:00', end_time: '11:00', status: 'confirmed' },
      fmtDate,
    );
    expect(chip.label).toBe('Cita · D(2026-12-05) 10:00');
    expect(chip.icon).toBe('calendar');
    expect(chip.hint).toBe('Servicio con cita el D(2026-12-05), de 10:00 a 11:00. Estado: Confirmada');
  });

  it('keeps an unknown booking status as is', () => {
    const chip = buildOrderItemFallbackChip(
      { date: '2026-12-05', start_time: '10:00', end_time: '11:00', status: 'rescheduled' },
      fmtDate,
    );
    expect(chip.hint).toContain('Estado: rescheduled');
  });

  it('shows a neutral chip when the line has no state and no booking', () => {
    const chip = buildOrderItemFallbackChip(null, fmtDate);
    expect(chip).toEqual({
      label: 'Sin estado',
      icon: 'minus-circle',
      hint: 'Este ítem no pasa por cocina ni producción y no tiene cita',
    });
  });
});

describe('resolveOrderItemBookings — la cita de ESA línea', () => {
  const booking = (id: number, product_id: number, product_variant_id: number | null = null) => ({
    id,
    product_id,
    product_variant_id,
    date: '2026-12-05',
    start_time: `${10 + id}:00`,
    end_time: `${11 + id}:00`,
    status: 'confirmed',
  });

  it('names the booking when one line and one booking of the service match', () => {
    const line = { id: 1, product_id: 7 };
    const lines = [line, { id: 2, product_id: 8 }];
    const b = booking(1, 7);
    expect(resolveOrderItemBookings(line, lines, [b, booking(2, 9)])).toEqual({
      kind: 'single',
      booking: b,
    });
  });

  it('pairs each line with its own booking when the variants tell them apart', () => {
    const corte = { id: 1, product_id: 7, product_variant_id: 70 };
    const barba = { id: 2, product_id: 7, product_variant_id: 71 };
    const bookings = [booking(1, 7, 71), booking(2, 7, 70)];
    const forCorte = resolveOrderItemBookings(corte, [corte, barba], bookings);
    const forBarba = resolveOrderItemBookings(barba, [corte, barba], bookings);
    expect(forCorte).toEqual({ kind: 'single', booking: bookings[1] });
    expect(forBarba).toEqual({ kind: 'single', booking: bookings[0] });
  });

  it('never assigns a specific booking when two lines share the same service', () => {
    const a = { id: 1, product_id: 7 };
    const b = { id: 2, product_id: 7 };
    const bookings = [booking(1, 7), booking(2, 7)];
    expect(resolveOrderItemBookings(a, [a, b], bookings)).toEqual({
      kind: 'ambiguous',
      bookings,
    });
    // Una sola cita y dos líneas del servicio: tampoco se le atribuye a una.
    expect(resolveOrderItemBookings(a, [a, b], [bookings[0]])).toEqual({
      kind: 'ambiguous',
      bookings: [bookings[0]],
    });
  });

  it('returns none for a line without product or without bookings of its service', () => {
    expect(resolveOrderItemBookings({ id: 1, product_id: null }, [], [booking(1, 7)])).toEqual({
      kind: 'none',
    });
    expect(resolveOrderItemBookings({ id: 1, product_id: 8 }, [], [booking(1, 7)])).toEqual({
      kind: 'none',
    });
  });
});

describe('buildOrderItemFallbackChip — citas ambiguas', () => {
  const fmtDate = (d: string) => `D(${d})`;

  it('counts the service bookings and lists them without naming one as the line\'s', () => {
    const chip = buildOrderItemFallbackChip(
      [
        { date: '2026-12-05', start_time: '10:00', end_time: '11:00', status: 'confirmed' },
        { date: '2026-12-06', start_time: '15:00', end_time: '16:00', status: 'pending' },
      ],
      fmtDate,
    );
    expect(chip.label).toBe('2 citas del servicio');
    expect(chip.icon).toBe('calendar');
    expect(chip.hint).toContain('no guarda cuál cita es de cada línea');
    expect(chip.hint).toContain('D(2026-12-05) de 10:00 a 11:00 (Confirmada)');
    expect(chip.hint).toContain('D(2026-12-06) de 15:00 a 16:00 (Pendiente)');
  });

  it('falls back to «Sin estado» for an empty list', () => {
    expect(buildOrderItemFallbackChip([], fmtDate).label).toBe('Sin estado');
  });
});
