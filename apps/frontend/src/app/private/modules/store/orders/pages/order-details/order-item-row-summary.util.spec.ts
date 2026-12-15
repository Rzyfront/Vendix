import {
  buildOrderItemFallbackChip,
  buildOrderItemPriceRows,
  buildOrderItemStateChips,
  buildOrderItemStatusColumnHeader,
  OrderItemStateInput,
  resolveOrderItemBookings,
} from './order-item-row-summary.util';

describe('buildOrderItemPriceRows — desglose completo de develop (P1-3, P1-4)', () => {
  const line = (over: Record<string, unknown> = {}) => ({
    base: 148148,
    discount: 0,
    taxes: [] as { name: string; rate: number | null; tax_type: string | null; amount: number }[],
    tax_total: 0,
    total: 148148,
    ...over,
  });

  it('rotula la base «Sin impuesto» y cierra con «Con impuesto» aunque no haya impuestos', () => {
    expect(buildOrderItemPriceRows(line())).toEqual({
      before: null,
      rows: [
        { label: 'Sin impuesto', amount: 148148, tone: 'base' },
        { label: 'Con impuesto', amount: 148148, tone: 'total' },
      ],
    });
  });

  it('muestra el precio tachado antes de la promo, el descuento y CADA impuesto con su nombre', () => {
    const result = buildOrderItemPriceRows(
      line({
        discount: 20000,
        taxes: [
          { name: 'IVA 19%', rate: 19, tax_type: 'IVA', amount: 24349 },
          { name: 'Bolsa', rate: null, tax_type: 'IBUA', amount: 66 },
        ],
        tax_total: 24415,
        total: 152563,
        total_before_discount: 176363,
      }),
    );
    expect(result.before).toBe(176363);
    expect(result.rows).toEqual([
      { label: 'Sin impuesto', amount: 148148, tone: 'base' },
      { label: 'Descuento', amount: -20000, tone: 'discount' },
      { label: 'IVA 19%', amount: 24349, tone: 'tax' },
      { label: 'Bolsa', amount: 66, tone: 'tax' },
      { label: 'Con impuesto', amount: 152563, tone: 'total' },
    ]);
  });

  it('no tacha nada si el precio antes de la promo no supera al total', () => {
    expect(
      buildOrderItemPriceRows(line({ discount: 500, total_before_discount: 148148 })).before,
    ).toBeNull();
  });
});

describe('buildOrderItemStateChips — todos los estados a la vez (P1-2)', () => {
  const noRefund = { refundedQty: 0, quantity: 2, isFull: false, isNcCovered: false };
  const sinEstado = { label: 'Sin estado', icon: 'minus-circle', hint: 'Sin estado' };
  const input = (over: Partial<OrderItemStateInput> = {}): OrderItemStateInput => ({
    kitchen: null,
    destination: null,
    production: null,
    selectedForFire: false,
    deliveredAt: null,
    refund: noRefund,
    cancelledAt: null,
    fallback: sinEstado,
    ...over,
  });
  const kinds = (chips: { kind: string }[]) => chips.map((c) => c.kind);

  it('plato KDS entregado y reembolsado parcial con NC: los tres estados juntos', () => {
    const chips = buildOrderItemStateChips(
      input({
        kitchen: { physical: false, label: 'Entregado', variant: 'primary', ticketId: 41 },
        destination: 'kds',
        deliveredAt: '2026-12-01T15:00:00Z',
        refund: { refundedQty: 1, quantity: 2, isFull: false, isNcCovered: true },
      }),
    );
    expect(kinds(chips)).toEqual(['kitchen', 'delivered', 'refunded']);
    expect(chips[0].label).toBe('KDS · Entregado');
    expect(chips[0].hint).toBe('Estado del plato en la pantalla de cocina (KDS), comanda #41');
    expect(chips[1]).toEqual(
      jasmine.objectContaining({ label: 'Entregado', hint: 'Entregado el ', at: '2026-12-01T15:00:00Z' }),
    );
    expect(chips[2].label).toBe('Reembolsado parcial 1/2 · NC');
    expect(chips[2].hint).toBe('Reembolsado 1 de 2, cubierto por nota crédito (NC)');
  });

  it('ítem cancelado y reembolsado: no esconde el reembolso detrás de «Cancelado»', () => {
    const chips = buildOrderItemStateChips(
      input({
        destination: 'stock',
        cancelledAt: '2026-12-01T16:00:00Z',
        refund: { refundedQty: 2, quantity: 2, isFull: true, isNcCovered: false },
      }),
    );
    expect(kinds(chips)).toEqual(['destination', 'refunded', 'cancelled']);
    expect(chips.map((c) => c.label)).toEqual(['Directo · Stock', 'Reembolsado', 'Cancelado']);
    expect(chips[2]).toEqual(
      jasmine.objectContaining({
        hint: 'Cancelado el ',
        at: '2026-12-01T16:00:00Z',
        hintEnd: '. No suma al total de la orden',
      }),
    );
  });

  it('producción con OP y entregado: chip de la OP con su estado y «Entregado»', () => {
    const chips = buildOrderItemStateChips(
      input({
        destination: 'production',
        production: {
          number: 'OP-0042',
          status: 'in_progress',
          statusText: 'En producción',
          variant: 'info',
        },
        deliveredAt: '2026-12-01T15:00:00Z',
      }),
    );
    // Develop mostraba el destino «Producción» y además la OP: se conservan los dos.
    expect(kinds(chips)).toEqual(['destination', 'production', 'delivered']);
    expect(chips[0].label).toBe('Producción');
    expect(chips[1]).toEqual(
      jasmine.objectContaining({
        label: 'OP-0042 · En producción',
        testId: 'production-order-chip',
        productionStatus: 'in_progress',
      }),
    );
  });

  it('destino sin estado de cocina: «KDS» o «Producción», y la selección para el lote', () => {
    expect(
      buildOrderItemStateChips(input({ destination: 'kds', selectedForFire: true })).map(
        (c) => c.label,
      ),
    ).toEqual(['KDS', 'Seleccionado']);
    expect(
      buildOrderItemStateChips(input({ destination: 'production' })).map((c) => c.label),
    ).toEqual(['Producción']);
  });

  it('QUI-1014: los chips de destino son neutros; solo los estados llevan color', () => {
    const variants = (destination: 'kds' | 'production' | 'stock') =>
      buildOrderItemStateChips(input({ destination }))
        .filter((c) => c.kind === 'destination')
        .map((c) => c.variant);
    expect(variants('kds')).toEqual(['neutral']);
    expect(variants('production')).toEqual(['neutral']);
    expect(variants('stock')).toEqual(['neutral']);
    // El estado de la OP sí trae su color (ámbar = en producción).
    const chips = buildOrderItemStateChips(
      input({
        destination: 'production',
        production: { number: 'OP-1', status: 'in_progress', statusText: 'En producción', variant: 'warning' },
      }),
    );
    expect(chips.find((c) => c.kind === 'production')?.variant).toBe('warning');
  });

  it('cocina física: «Cocina (KDS) · …» con su comanda (develop nombraba el destino y el estado)', () => {
    const [chip] = buildOrderItemStateChips(
      input({
        kitchen: { physical: true, label: 'En preparación', variant: 'warning', ticketId: null },
      }),
    );
    expect(chip.label).toBe('Cocina (KDS) · En preparación');
    expect(chip.hint).toBe('Estado del plato en cocina');
  });

  it('sin ningún estado: solo el chip de respaldo', () => {
    const chips = buildOrderItemStateChips(input());
    expect(kinds(chips)).toEqual(['fallback']);
    expect(chips[0]).toEqual(
      jasmine.objectContaining({
        label: 'Sin estado',
        testId: 'order-item-fallback-chip',
        variant: 'neutral',
      }),
    );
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

  it('QUI-1152: un servicio «solo fecha» sin hora elegida muestra solo la fecha, nunca 00:00', () => {
    const chip = buildOrderItemFallbackChip(
      { date: '2026-12-12', start_time: '00:00', end_time: '00:00', status: 'confirmed' },
      fmtDate,
    );
    expect(chip.label).toBe('Cita · D(2026-12-12)');
    expect(chip.hint).toBe('Servicio con cita el D(2026-12-12), sin hora. Estado: Confirmada');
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

  it('P2-2: un plato pendiente de enviar dice «Pendiente de cocina», no «Sin estado»', () => {
    const chip = buildOrderItemFallbackChip(null, fmtDate, { pendingKitchen: true });
    expect(chip.label).toBe('Pendiente de cocina');
    expect(chip.icon).toBe('chef-hat');
    expect(chip.hint).not.toContain('no pasa por cocina');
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

  it('QUI-1152: una cita «solo fecha» de la lista sale sin «de 00:00 a 00:00»', () => {
    const chip = buildOrderItemFallbackChip(
      [
        { date: '2026-12-12', start_time: '00:00', end_time: '00:00', status: 'cancelled' },
        { date: '2026-12-14', start_time: '00:00', end_time: '00:00', status: 'confirmed' },
      ],
      fmtDate,
    );
    expect(chip.hint).toContain('Citas: D(2026-12-12) (Cancelada); D(2026-12-14) (Confirmada)');
    expect(chip.hint).not.toContain('00:00');
  });

  it('falls back to «Sin estado» for an empty list', () => {
    expect(buildOrderItemFallbackChip([], fmtDate).label).toBe('Sin estado');
  });
});

describe('buildOrderItemStatusColumnHeader — columna por industria (QUI-1210 S1)', () => {
  it('dice «Estado» y no habla de cocina ni KDS en una tienda sin restaurante', () => {
    const header = buildOrderItemStatusColumnHeader(false);
    expect(header.label).toBe('Estado');
    expect(header.hint).not.toMatch(/cocina|KDS/i);
  });

  it('dice «Cocina / Estado» en una tienda con la industria de restaurantes', () => {
    const header = buildOrderItemStatusColumnHeader(true);
    expect(header.label).toBe('Cocina / Estado');
    expect(header.hint).toContain('pantalla de cocina (KDS)');
  });
});
