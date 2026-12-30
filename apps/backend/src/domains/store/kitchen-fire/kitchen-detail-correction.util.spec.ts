import {
  kitchenDetailCorrectionDocumentId,
  kitchenDetailLabels,
  parseKitchenDetailCorrectionDocumentId,
  queueDetailCorrectionsInTx,
  type KitchenDetailChanges,
} from './kitchen-detail-correction.util';

/**
 * Como cajero de un restaurante, quiero que al cambiar la nota o «Para llevar» de
 * un plato que cocina ya tiene en papel salga su hoja de corrección, y que no salga
 * ninguna si la comanda aún no se imprime.
 */
describe('QUI-1512 — hoja de corrección de notas y «Para llevar»', () => {
  const NOTE: KitchenDetailChanges = {
    lines: [{ order_item_id: 1, note: { before: null, after: 'sin cebolla' } }],
  };
  const PRINTED = { status: 'printed', error_code: null, claim_id: null };
  const QUEUED = { status: 'pending', error_code: null, claim_id: null };

  const run = async (
    o: {
      mode?: string;
      autoFire?: boolean;
      changes?: KitchenDetailChanges;
      order?: Record<string, unknown>;
      tickets?: any[];
      tasks?: any[];
      restaurant?: Record<string, unknown>;
      lines?: any[];
      events?: any[];
    } = {},
  ) => {
    const settings = {
      restaurant: {
        kitchen_mode: o.mode ?? 'physical',
        kds_delivery_mode: 'off',
        kitchen_auto_fire: { enabled: o.autoFire ?? true },
        ...o.restaurant,
      },
    };
    const tasks = o.tasks ?? [{ kitchen_ticket_id: 90, ...PRINTED }];
    const tx: any = {
      store_settings: { findFirst: jest.fn().mockResolvedValue({ settings }) },
      stores: { findFirst: jest.fn().mockResolvedValue({ industries: ['restaurant'] }) },
      orders: {
        findFirst: jest.fn().mockResolvedValue({
          state: 'processing', delivery_type: 'dine_in', service_session_id: null, table_sessions: [],
          ...o.order,
        }),
      },
      kitchen_tickets: {
        findMany: jest.fn().mockResolvedValue(o.tickets ?? [ticket(90, [1])]),
      },
      kitchen_print_tasks: {
        findMany: jest.fn().mockResolvedValue(tasks),
        findFirst: jest.fn(async ({ where }: any) =>
          tasks.find((t) => t.kitchen_ticket_id === where.kitchen_ticket_id) ?? null),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      order_events: { findMany: jest.fn().mockResolvedValue(o.events ?? []) },
      order_items: { findMany: jest.fn().mockResolvedValue(o.lines ?? []) },
    };
    const record = jest.fn().mockResolvedValue({ id: 7 });
    const sheets = await queueDetailCorrectionsInTx(tx, {
      store_id: 4,
      order_id: 100,
      changes: o.changes ?? NOTE,
      history: { record } as any,
    });
    return { sheets, record, queued: tx.kitchen_print_tasks.createMany };
  };
  const ticket = (id: number, lines: number[], over: Record<string, unknown> = {}) => ({
    id, table_id: null, auto_printed_at: null, manual_printed_at: null,
    items: lines.map((order_item_id) => ({ order_item_id, status: 'in_preparation' })),
    ...over,
  });

  it('el id va y vuelve, y no se confunde con el de unidades canceladas', () => {
    expect(kitchenDetailCorrectionDocumentId(90, 7)).toBe('90:correction:details:7');
    expect(parseKitchenDetailCorrectionDocumentId('90:correction:details:7:12')).toEqual({
      ticketId: 90, eventId: 7, kdsId: 12,
    });
    expect(parseKitchenDetailCorrectionDocumentId('90:correction:5:1:3')).toBeNull();
  });

  it('dice el antes y el ahora', () => {
    expect(
      kitchenDetailLabels({
        order_item_id: 1,
        note: { before: 'con sal', after: 'sin sal' },
        takeaway: { before: false, after: true },
      }),
    ).toEqual(['Ahora: PARA LLEVAR', 'Nota antes: con sal', 'Nota ahora: sin sal']);
    expect(kitchenDetailLabels({ order_item_id: 1, note: { before: 'x', after: null } })).toEqual([
      'Nota antes: x', 'Ahora: sin nota',
    ]);
  });

  it('comanda ya impresa por el servidor: la corrección entra a la misma cola', async () => {
    const { sheets, record, queued } = await run();
    expect(sheets).toEqual([{ document_id: '90:correction:details:7', central: true }]);
    expect(record.mock.calls[0][1]).toMatchObject({ type: 'kitchen_corrected', payload: NOTE });
    expect(queued.mock.calls[0][0].data[0]).toMatchObject({
      kind: 'correction', kitchen_ticket_id: 90, document_id: '90:correction:details:7',
    });
  });

  it('comanda aún en cola: sale ya con la nota, sin hoja de corrección', async () => {
    const { sheets, record } = await run({ tasks: [{ kitchen_ticket_id: 90, ...QUEUED }] });
    expect(sheets).toEqual([]);
    expect(record).not.toHaveBeenCalled();
  });

  it.each([
    ['«Enviar a cocina al pedir» apagado', { autoFire: false }],
    ['cocina en pantalla', { mode: 'virtual' }],
    ['plato que no ha ido a cocina', { tickets: [] }],
    ['plato que no está en esa comanda', { tickets: [ticket(90, [2])] }],
    ['pedido terminado', { order: { state: 'finished' } }],
  ])('%s: no sale nada solo', async (_label, opts) => {
    expect((await run(opts)).sheets).toEqual([]);
  });

  it('física: una sola hoja aunque el cambio esté en dos comandas; híbrida: una por estación', async () => {
    const changes: KitchenDetailChanges = {
      lines: [NOTE.lines[0], { order_item_id: 2, takeaway: { before: false, after: true } }],
    };
    const tickets = [ticket(90, [1]), ticket(91, [2])];
    const tasks = [90, 91].map((kitchen_ticket_id) => ({ kitchen_ticket_id, ...PRINTED }));
    expect((await run({ changes, tickets, tasks })).sheets.map((s) => s.document_id)).toEqual([
      '91:correction:details:7',
    ]);
    expect(
      (await run({ changes, tickets, tasks, mode: 'hybrid' })).sheets.map((s) => s.document_id),
    ).toEqual(['90:correction:details:7', '91:correction:details:7']);
  });

  it('híbrida impresa desde una pantalla: la corrige la pantalla que guardó', async () => {
    const printed = [ticket(90, [1], { manual_printed_at: new Date() })];
    expect((await run({ mode: 'hybrid', tasks: [], tickets: printed })).sheets).toEqual([
      { document_id: '90:correction:details:7', central: false },
    ]);
    expect((await run({ mode: 'hybrid', tasks: [] })).sheets).toEqual([]);
  });

  describe('QUI-1518 — híbrida: lo que no se prepara', () => {
    const onScreen = ticket(90, [], {
      items: [{ order_item_id: 1, status: 'pending', is_delivery_only: true }],
    });
    const line = { id: 1, product_id: 500, product_variant_id: null, quantity: 2, cancelled_at: null, delivered_at: null };
    const paper = {
      mode: 'hybrid',
      lines: [line],
      events: [{
        event_type: 'kitchen_fired',
        order_item_id: null,
        payload: {
          ticket_ids: [90],
          paper_items: [{ order_item_id: 1, product_id: 500, product_variant_id: null, quantity: 2 }],
        },
      }],
    };

    it('lo que solo está «Por entregar» en la pantalla no saca hoja', async () => {
      const off = { ...paper, tickets: [onScreen], restaurant: { kds_delivery_mode: 'all' } };
      expect((await run(off)).sheets).toEqual([]);
    });

    it.each([
      ['pendiente', line, {}],
      ['entregado solo', { ...line, delivered_at: new Date() }, { auto_delivery: true }],
    ])('lo elegido para el papel sí se corrige (%s)', async (_label, item, extra) => {
      const on = {
        ...paper, lines: [item], tickets: [ticket(90, [])],
        restaurant: { paper_delivery_mode: 'all', ...extra },
      };
      expect((await run(on)).sheets.map((s) => s.document_id)).toEqual(['90:correction:details:7']);
    });
  });

  it('en un domicilio «Para llevar» no cambia el papel; la nota de la orden sí', async () => {
    const order = { delivery_type: 'home_delivery' };
    const takeaway = { lines: [{ order_item_id: 1, takeaway: { before: false, after: true } }] };
    expect((await run({ order, changes: takeaway })).sheets).toEqual([]);
    const order_note = { before: null, after: 'todo sin sal' };
    expect((await run({ order, changes: { lines: [], order_note } })).sheets).toHaveLength(1);
  });
});
