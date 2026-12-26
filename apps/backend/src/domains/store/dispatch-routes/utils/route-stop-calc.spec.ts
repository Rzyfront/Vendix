import {
  aggregateRouteTotals,
  buildRouteReconciliation,
  buildStopsData,
  computeRouteTotals,
  deriveExpectedCollection,
  derivePendingAmount,
  deriveStopIsPrepaid,
  resolveIsPrepaid,
} from './route-stop-calc';

describe('resolveIsPrepaid (safe default = COD)', () => {
  it('returns false when needs_collection is explicitly true (COD wins over invoice)', () => {
    expect(
      resolveIsPrepaid({
        needs_collection: true,
        invoice: { payment_date: new Date() },
      }),
    ).toBe(false);
  });

  it('returns true when invoice has payment_date (legacy fallback)', () => {
    expect(
      resolveIsPrepaid({
        needs_collection: null,
        invoice: { payment_date: new Date() },
      }),
    ).toBe(true);
  });

  it('returns false when needs_collection is null and no invoice (safe default)', () => {
    expect(resolveIsPrepaid({ needs_collection: null })).toBe(false);
    expect(resolveIsPrepaid({})).toBe(false);
    expect(resolveIsPrepaid({ invoice: null })).toBe(false);
  });

  it('treats explicit needs_collection=false as COD (does NOT mark as prepaid)', () => {
    // Regression: previous bug marked a note with explicit `false` as prepaid
    // if there was no paid invoice. The fix requires a paid invoice to mark
    // a note as prepaid.
    expect(resolveIsPrepaid({ needs_collection: false })).toBe(false);
  });

  it('returns false when invoice exists but has no payment_date', () => {
    expect(
      resolveIsPrepaid({ needs_collection: null, invoice: { payment_date: null } }),
    ).toBe(false);
  });

  // ── El saldo vivo manda sobre la bandera congelada ───────────────────────
  // `needs_collection` se congela al crear la remisión y nadie la reescribe.
  // Si el cliente paga después, la parada exigía recaudo sobre una orden ya
  // saldada (doble cobro). Estos casos fijan la nueva precedencia.

  it('marks a COD note as prepaid once its order balance reaches zero', () => {
    expect(
      resolveIsPrepaid({
        needs_collection: true,
        order: { remaining_balance: 0 },
      }),
    ).toBe(true);
  });

  it('tolerates a one-cent residual as fully paid (mismo umbral que OrderFlowService)', () => {
    expect(
      resolveIsPrepaid({
        needs_collection: true,
        order: { remaining_balance: '0.01' },
      }),
    ).toBe(true);
  });

  it('keeps a COD note with a live balance as NOT prepaid (contra entrega intacto)', () => {
    expect(
      resolveIsPrepaid({
        needs_collection: true,
        order: { remaining_balance: 150000 },
      }),
    ).toBe(false);
    // Sin needs_collection tampoco: el saldo positivo es suficiente.
    expect(
      resolveIsPrepaid({
        needs_collection: null,
        order: { remaining_balance: '0.02' },
      }),
    ).toBe(false);
  });

  it('falls back to needs_collection when the order carries no balance signal', () => {
    expect(
      resolveIsPrepaid({ needs_collection: true, order: { remaining_balance: null } }),
    ).toBe(false);
    expect(resolveIsPrepaid({ needs_collection: true, order: null })).toBe(false);
  });
});

describe('aggregateRouteTotals (live route aggregates)', () => {
  it('sums only non-prepaid stops into total_collected and total_to_collect', () => {
    const totals = aggregateRouteTotals([
      { is_prepaid: false, dispatch_note_grand_total: 100, collected_amount: 100 },
      { is_prepaid: false, dispatch_note_grand_total: 200, collected_amount: 50 },
      { is_prepaid: true, dispatch_note_grand_total: 500 },
    ]);
    expect(totals.total_collected).toBe(150);
    expect(totals.total_to_collect).toBe(300);
    expect(totals.total_prepaid).toBe(500);
    expect(totals.total_credit).toBe(0);
    expect(totals.total_withholdings).toBe(0);
    expect(totals.total_changes).toBe(0);
  });

  it('counts anticipo into collected and handles string decimals', () => {
    const totals = aggregateRouteTotals([
      {
        is_prepaid: false,
        dispatch_note_grand_total: '100.50',
        collected_amount: '60.25',
        anticipo_amount: '40.25',
      },
    ]);
    expect(totals.total_collected).toBe(100.5);
    expect(totals.total_to_collect).toBe(100.5);
  });

  it('QUI-1127: a delivered_only partial stop adds only its delivered value to total_to_collect', () => {
    const totals = aggregateRouteTotals([
      {
        is_prepaid: false,
        dispatch_note_grand_total: 200,
        collected_amount: 150,
        result: 'partial',
        partial_collection_mode: 'delivered_only',
        undelivered_amount: 50,
      },
      {
        is_prepaid: false,
        dispatch_note_grand_total: 200,
        collected_amount: 200,
        result: 'partial',
        partial_collection_mode: 'full',
        undelivered_amount: 50,
      },
    ]);
    expect(totals.total_to_collect).toBe(350); // 150 + 200
    expect(totals.total_collected).toBe(350);
  });

  it('returns zeros for an empty stop list', () => {
    const totals = aggregateRouteTotals([]);
    expect(totals).toEqual({
      total_collected: 0,
      total_changes: 0,
      total_withholdings: 0,
      total_credit: 0,
      total_prepaid: 0,
      total_to_collect: 0,
    });
  });

  it('sums withholdings, changes, and credit from non-prepaid stops only', () => {
    const totals = aggregateRouteTotals([
      {
        is_prepaid: false,
        dispatch_note_grand_total: 1000,
        collected_amount: 800,
        withholding_amount: 100,
        change_amount: 50,
        credit_amount: 50,
      },
      // The prepaid stop should NOT contribute to withholdings/changes/credit.
      {
        is_prepaid: true,
        dispatch_note_grand_total: 999,
        collected_amount: 0,
        withholding_amount: 999,
        change_amount: 999,
        credit_amount: 999,
      },
    ]);
    expect(totals.total_withholdings).toBe(100);
    expect(totals.total_changes).toBe(50);
    expect(totals.total_credit).toBe(50);
  });
});

describe('buildStopsData (safe defaults)', () => {
  const notes = new Map([
    [10, { id: 10, grand_total: 100, needs_collection: true, invoice: null }],
    [
      11,
      {
        id: 11,
        grand_total: 200,
        needs_collection: null,
        invoice: { payment_date: new Date() },
      },
    ],
    [12, { id: 12, grand_total: 300, needs_collection: null, invoice: null }],
  ]);

  it('marks COD note (needs_collection=true) as not prepaid', () => {
    const [stop] = buildStopsData([{ dispatch_note_id: 10 }], notes);
    expect(stop.is_prepaid).toBe(false);
  });

  it('marks note with paid invoice as prepaid', () => {
    const [stop] = buildStopsData([{ dispatch_note_id: 11 }], notes);
    expect(stop.is_prepaid).toBe(true);
  });

  it('marks note without invoice and no explicit needs_collection as COD (safe default)', () => {
    const [stop] = buildStopsData([{ dispatch_note_id: 12 }], notes);
    expect(stop.is_prepaid).toBe(false);
  });
});

describe('computeRouteTotals + buildRouteReconciliation consistency', () => {
  const notes = new Map([
    [1, { id: 1, grand_total: 100, needs_collection: true, invoice: null }],
    [2, { id: 2, grand_total: 200, needs_collection: true, invoice: null }],
    [3, { id: 3, grand_total: 500, needs_collection: null, invoice: { payment_date: new Date() } }],
  ]);

  const stops = buildStopsData(
    [
      { dispatch_note_id: 1, stop_sequence: 1 },
      { dispatch_note_id: 2, stop_sequence: 2 },
      { dispatch_note_id: 3, stop_sequence: 3 },
    ],
    notes,
  );

  it('matches close-time totals with the same logic', () => {
    const { total_to_collect, total_prepaid } = computeRouteTotals(stops, notes);
    expect(total_to_collect).toBe(300);
    expect(total_prepaid).toBe(500);
  });

  it('reconciliation by_stop mirrors stop is_prepaid and grand_total', () => {
    const r = buildRouteReconciliation(
      stops.map((s, i) => ({
        stop_sequence: i + 1,
        dispatch_note_id: s.dispatch_note_id,
        is_prepaid: s.is_prepaid,
        result: null,
        collected_amount: s.collected_amount,
        anticipo_amount: s.anticipo_amount,
        dispatch_note_grand_total: notes.get(s.dispatch_note_id)?.grand_total,
      })),
      { is_closed: false },
    );
    expect(r.by_stop).toHaveLength(3);
    expect(r.by_stop[0].is_prepaid).toBe(false);
    expect(r.by_stop[2].is_prepaid).toBe(true);
    expect(r.by_stop[2].expected).toBe(0);
  });
});

/**
 * QUI-1376 — como encargado de despacho, quiero que «Total a recaudar» reste el
 * abono desde que armo la ruta, para que el conductor salga con el valor real.
 */
describe('computeRouteTotals descuenta el abono desde el principio', () => {
  const note = (id: number, order_id: number, grand_total: number, remaining_balance: number) =>
    [id, { id, order_id, grand_total, needs_collection: true, order: { remaining_balance } }] as const;
  const totals = (...rows: ReturnType<typeof note>[]) => {
    const notes = new Map(rows);
    return computeRouteTotals(
      buildStopsData(rows.map(([id]) => ({ dispatch_note_id: id })), notes),
      notes,
    ).total_to_collect;
  };

  it('orden de 595 con abono de 200: 395', () => {
    expect(totals(note(1, 1, 595, 395))).toBe(395);
  });

  it('dos remisiones de la misma orden con abono: 990, no 1.190', () => {
    expect(totals(note(1, 1, 595, 990), note(2, 1, 595, 990))).toBe(990);
    // Otra orden no comparte ese saldo.
    expect(totals(note(1, 1, 595, 990), note(2, 1, 595, 990), note(3, 2, 100, 100))).toBe(1090);
  });

  it('una remisión de solo una parte de la orden pide su propio valor', () => {
    expect(totals(note(1, 1, 300, 990))).toBe(300);
  });

  it('agregar una parada cuenta lo ya liquidado una sola vez', () => {
    const notes = new Map([note(1, 1, 595, 395), note(2, 1, 595, 395), note(3, 2, 100, 100)]);
    const { total_to_collect } = computeRouteTotals(
      buildStopsData([{ dispatch_note_id: 2 }], notes),
      notes,
      [
        { dispatch_note_id: 1, is_prepaid: false, status: 'delivered', result: 'delivered', collected_amount: 595 },
        { dispatch_note_id: 3, is_prepaid: false, status: 'released', result: 'released' },
      ],
    );
    expect(total_to_collect).toBe(990);
  });

  it('el cuadre por parada reparte el mismo saldo', () => {
    const stop = (dispatch_note_id: number) => ({
      stop_sequence: dispatch_note_id,
      dispatch_note_id,
      is_prepaid: false,
      result: null,
      dispatch_note_grand_total: 595,
      order_id: 1,
      order_remaining_balance: 990,
    });
    const r = buildRouteReconciliation([stop(1), stop(2)], { is_closed: false });
    expect(r.by_stop.map((s) => s.expected)).toEqual([595, 395]);
    expect(r.total_to_collect).toBe(990);
    expect(r.pending_collection).toBe(990);
  });
});

describe('deriveStopIsPrepaid after a route collection', () => {
  const note = { grand_total: 10000, order: { remaining_balance: 0 } };

  it('a COD stop collected on the route is NOT prepaid even though the order balance is now 0', () => {
    expect(
      deriveStopIsPrepaid({
        status: 'delivered',
        collected_amount: 10000,
        dispatch_note: note,
      }),
    ).toBe(false);
  });

  it('QUI-1127: a partial stop collected on the route is NOT prepaid either', () => {
    expect(
      deriveStopIsPrepaid({
        status: 'partial',
        collected_amount: 10000,
        dispatch_note: note,
      }),
    ).toBe(false);
  });

  it('a stop settled only with withholding is NOT prepaid', () => {
    expect(
      deriveStopIsPrepaid({
        status: 'delivered',
        collected_amount: 0,
        withholding_amount: 350,
        dispatch_note: note,
      }),
    ).toBe(false);
  });

  it('a paid stop delivered with collection 0 stays prepaid', () => {
    expect(
      deriveStopIsPrepaid({
        status: 'delivered',
        collected_amount: 0,
        dispatch_note: note,
      }),
    ).toBe(true);
  });

  it('a pending stop of a paid order stays prepaid (live derivation unchanged)', () => {
    expect(
      deriveStopIsPrepaid({ status: 'pending', dispatch_note: note }),
    ).toBe(true);
  });
});

describe('derivePendingAmount', () => {
  const stop = (note: any, extra: any = {}) =>
    ({ is_prepaid: false, dispatch_note: note, ...extra }) as any;

  it('uses the live order balance, capped at the note total', () => {
    expect(
      derivePendingAmount(
        stop({ grand_total: 200, order: { remaining_balance: 120.5 } }),
      ),
    ).toBe(120.5);
    expect(
      derivePendingAmount(
        stop({ grand_total: 100, order: { remaining_balance: 500 } }),
      ),
    ).toBe(100);
  });

  it('is 0 for a fully paid order', () => {
    expect(
      derivePendingAmount(
        stop({ grand_total: 200, order: { remaining_balance: 0 } }),
      ),
    ).toBe(0);
  });

  it('falls back to grand_total without an order balance, 0 without a note', () => {
    expect(derivePendingAmount(stop({ grand_total: 80 }))).toBe(80);
    expect(derivePendingAmount(stop(null))).toBe(0);
  });
});

describe('deriveExpectedCollection (QUI-1376)', () => {
  it('a rejected or released stop expects nothing', () => {
    expect(deriveExpectedCollection({ grand_total: 595, result: 'rejected' })).toBe(0);
    expect(deriveExpectedCollection({ grand_total: 595, result: 'released' })).toBe(0);
  });

  it('what was paid before the route is not expected again, before or after collecting', () => {
    const half_paid = { grand_total: 595, order_remaining_balance: 395 };
    expect(deriveExpectedCollection(half_paid)).toBe(395);
    expect(
      deriveExpectedCollection({
        ...half_paid,
        result: 'delivered',
        collected_amount: 395,
        order_remaining_balance: 0,
      }),
    ).toBe(395);
  });

  it('what the customer withheld is not money the driver brings', () => {
    expect(
      deriveExpectedCollection({
        grand_total: 595,
        result: 'delivered',
        collected_amount: 582.5,
        withholding_amount: 12.5,
        order_remaining_balance: 0,
      }),
    ).toBe(582.5);
  });

  it('a delivered_only partial expects what was delivered, to the cent', () => {
    expect(
      deriveExpectedCollection({
        grand_total: 140.3,
        result: 'partial',
        partial_collection_mode: 'delivered_only',
        undelivered_amount: 81.47,
      }),
    ).toBe(58.83);
  });

  it('a rejected prepaid stop does not count as prepaid', () => {
    expect(
      aggregateRouteTotals([
        {
          is_prepaid: true,
          result: 'rejected',
          dispatch_note_grand_total: 595,
          collected_amount: 0,
          anticipo_amount: 0,
          change_amount: 0,
          withholding_amount: 0,
          credit_amount: 0,
        } as any,
      ]).total_prepaid,
    ).toBe(0);
  });
});
