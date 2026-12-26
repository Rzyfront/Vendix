import { CreditNotesService } from './credit-notes.service';
import { returnNoteOfRefund, type UndeliveredReturn } from './undelivered-return.util';

/**
 * QUI-1383 — la nota de una entrega parcial llega con lo que volvió, sin que la
 * persona (ni el navegador) decida las cantidades.
 */
const row = (over: Partial<UndeliveredReturn> = {}): UndeliveredReturn => ({
  id: 50,
  dispatch_number: 'DV-50',
  status: 'received',
  uncollected: false,
  is_unpaid: false,
  settled_at: new Date('2026-12-05T15:00:00Z'),
  route: { id: 7, route_number: 'PLN-7' },
  dispatch_note: { id: 40, dispatch_number: 'RM-40' },
  order_id: 1,
  items: [{ order_item_id: 11, product_name: 'Café', quantity: 2 }],
  decision: null,
  debt_applied_amount: null,
  credit_note: null,
  other_note: null,
  is_credited: false,
  replaced: false,
  proposal: {
    invoice: { id: 9, invoice_number: 'FE-9', status: 'accepted', is_unreadable: false },
    items: [{ source_invoice_item_id: 71, quantity: 2, unit_price: 100 }],
  },
  ...over,
});

function build(found: UndeliveredReturn | null) {
  const prisma = {
    dispatch_route_stops: {
      findFirst: jest.fn(async () => (found ? { dispatch_note: { order_id: 1 } } : null)),
    },
  };
  const service = new CreditNotesService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  jest.spyOn(service, 'undeliveredReturns').mockResolvedValue(found ? [found] : []);
  return (dto: Record<string, unknown>) =>
    (
      service as unknown as { withUndeliveredItems: (dto: unknown) => Promise<unknown> }
    ).withUndeliveredItems(dto);
}
const dto = (over: Record<string, unknown> = {}) => ({
  related_invoice_id: 9,
  return_dispatch_note_id: 50,
  ...over,
});

describe('CreditNotesService — nota de una entrega parcial (QUI-1383)', () => {
  it('una nota normal no cambia', async () => {
    const input = { related_invoice_id: 9, items: [] };
    await expect(build(null)(input)).resolves.toBe(input);
  });

  it('pone productos, cantidades y motivo; lo que mande el navegador no cuenta', async () => {
    const items = [{ source_invoice_item_id: 71, quantity: 5, unit_price: 1 }];
    await expect(build(row())(dto({ items }))).resolves.toMatchObject({
      items: [{ source_invoice_item_id: 71, quantity: 2, unit_price: 100 }],
      refund_answers: [],
      note_concept_code: '1',
      reason: 'Entrega parcial de la remisión RM-40: no se entregó 2 × Café',
    });
  });

  it.each([
    ['ya tiene nota', row({ credit_note: { id: 5 } as never }), 'INVOICING_RETURN_NOTE_001'],
    ['nada por descontar', row({ proposal: null }), 'INVOICING_RETURN_NOTE_001'],
    ['ya se repuso', row({ replaced: true }), 'INVOICING_RETURN_NOTE_002'],
    ['no existe', null, 'INVOICING_FIND_001'],
  ])('rechaza cuando %s', async (_name, found, errorCode) => {
    await expect(build(found)(dto())).rejects.toMatchObject({ errorCode });
  });

  it('rechaza otra factura y la mezcla con un reembolso', async () => {
    await expect(build(row())(dto({ related_invoice_id: 10 }))).rejects.toMatchObject({
      errorCode: 'INVOICING_RETURN_NOTE_001',
    });
    await expect(build(row())(dto({ refund_id: 3 }))).rejects.toMatchObject({
      errorCode: 'INVOICING_NOTE_SOURCE_001',
    });
  });
});

describe('nota hecha desde la factura por lo que volvió de la ruta', () => {
  const items = [{ source_invoice_item_id: 71, quantity: 2, unit_price: 100 }];
  const match = (found: UndeliveredReturn, over: Record<string, unknown> = {}) => {
    const service = Object.create(CreditNotesService.prototype);
    service.undeliveredReturns = async () => [found];
    return service.matchingReturn(
      { id: 9, order_id: 1 },
      { related_invoice_id: 9, items, note_concept_code: '1', ...over },
    );
  };

  it('es la nota de esa devolución', async () => {
    await expect(match(row())).resolves.toBe(50);
    await expect(
      match(row(), { refund_answers: [{ refund_id: 3, is_included: false }] }),
    ).resolves.toBe(50);
  });

  it.each([
    ['otras unidades', row(), { items: [{ ...items[0], quantity: 3 }] }],
    ['otro precio', row(), { items: [{ ...items[0], unit_price: 90 }] }],
    ['la factura completa', row(), { items: undefined }],
    ['otro concepto', row(), { note_concept_code: '3' }],
    ['incluye un reembolso', row(), { refund_answers: [{ refund_id: 3, is_included: true }] }],
    ['ya se repuso', row({ replaced: true }), {}],
    ['ya no hay nada por descontar', row({ proposal: null }), {}],
  ])('no se liga: %s', async (_name, found, over) => {
    await expect(match(found, over)).resolves.toBeUndefined();
  });
});

describe('returnNoteOfRefund (QUI-1383)', () => {
  const note = { id: 5, invoice_number: 'NC-5', status: 'draft' };
  const prisma = (earlier: number, stops = 1, abono?: number, replaced = 0) => ({
    dispatch_notes: {
      findMany: async () =>
        replaced
          ? [
              {
                related_dispatch_id: 50,
                dispatch_note_items: [
                  { product_id: 3, product_variant_id: null, dispatched_quantity: replaced },
                ],
              },
            ]
          : [],
    },
    // Venta de 5 × 100: se entregaron 3 y se cobró solo lo entregado.
    orders: {
      findMany: async () => [],
      findFirst: async () => ({
        dispatch_notes: [
          {
            order: { grand_total: 500, payments: [{ amount: abono, withheld_amount: 0 }] },
            dispatch_route_stops: [
              {
                partial_collection_mode: 'delivered_only',
                undelivered_amount: 200,
                return_dispatch_note: { id: 50, dispatch_note_items: [] },
              },
            ],
          },
        ],
      }),
    },
    dispatch_route_stops: {
      findMany: async () =>
        Array.from({ length: stops }, () => ({
          partial_collection_mode: abono === undefined ? 'full' : 'delivered_only',
          return_dispatch_note: {
            id: 50,
            dispatch_note_items: [
              { sales_order_item_id: 11, product_id: 3, product_variant_id: null, dispatched_quantity: 2 },
            ],
            return_resolution: { credit_note: note },
          },
        })),
    },
    order_items: { findMany: async () => [{ id: 11, product_id: 3, product_variant_id: null }] },
    refunds: {
      findMany: async () =>
        earlier ? [{ refund_items: [{ order_item_id: 11, quantity: earlier }] }] : [],
    },
  });
  const check = (quantity: number, earlier = 0, stops = 1, abono?: number, by_route?: number) =>
    returnNoteOfRefund(prisma(earlier, stops, abono) as never, {
      id: 55,
      order_id: 1,
      refund_items: [{ order_item_id: 11, quantity, route_returned_quantity: by_route }],
    });

  it('el reembolso de lo que volvió ya está en la nota', async () => {
    await expect(check(2)).resolves.toEqual({ ...note, whole: true });
  });

  it('si reembolsa más, la nota solo cubre una parte', async () => {
    await expect(check(3)).resolves.toMatchObject({ id: 5, whole: false });
  });

  it('la unidad repuesta no está en la nota: la tiene el cliente', async () => {
    const covered = (quantity: number) =>
      returnNoteOfRefund(prisma(0, 1, undefined, 1) as never, {
        id: 55,
        order_id: 1,
        refund_items: [{ order_item_id: 11, quantity }],
      });
    await expect(covered(1)).resolves.toMatchObject({ id: 5, whole: true });
    await expect(covered(2)).resolves.toMatchObject({ id: 5, whole: false });
  });

  it('QUI-1376: la nota solo cubre las que volvieron con la ruta', async () => {
    await expect(check(2, 0, 1, undefined, 0)).resolves.toBeNull();
    await expect(check(2, 0, 1, undefined, 1)).resolves.toMatchObject({ id: 5, whole: false });
  });

  it('un reembolso anterior ya usó esas unidades', async () => {
    await expect(check(1, 2)).resolves.toBeNull();
  });

  it('cobrada solo lo entregado: cruza cuando el abono ya las había pagado', async () => {
    await expect(check(2, 0, 1, 300)).resolves.toBeNull();
    await expect(check(2, 0, 1, 500)).resolves.toMatchObject({ id: 5, whole: true });
  });

  it('un reembolso anterior a la entrega no es de lo que volvió en ella', async () => {
    const client = prisma(0);
    const stops = await client.dispatch_route_stops.findMany();
    const settled_at = new Date('2026-12-05T15:00:00Z');
    client.dispatch_route_stops.findMany = async () => stops.map((stop) => ({ ...stop, settled_at }));
    const refundedOn = (created_at: Date) =>
      returnNoteOfRefund(client as never, {
        id: 55,
        order_id: 1,
        created_at,
        refund_items: [{ order_item_id: 11, quantity: 2 }],
      });
    await expect(refundedOn(new Date('2026-12-04T15:00:00Z'))).resolves.toBeNull();
    await expect(refundedOn(new Date('2026-12-06T15:00:00Z'))).resolves.toMatchObject({ id: 5 });
  });

  it('sin nota de una entrega parcial no hay nada que cruzar', async () => {
    await expect(check(2, 0, 0)).resolves.toBeNull();
  });
});
