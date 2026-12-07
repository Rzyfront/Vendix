import { RequestContextService } from '@common/context/request-context.service';
import { ReturnReplacementService } from './return-replacement.service';
import {
  RETURN_REPLACEMENT_MESSAGES,
  evaluateReturnReplacement,
} from './utils/return-replacement.util';

/**
 * QUI-1127 fase 2 — reuse a partial-delivery return to ship the replacement
 * at $0, only when the customer paid the full order at the stop.
 */
describe('ReturnReplacementService', () => {
  const STORE_ID = 100;
  const USER_ID = 7;

  const ORIGINAL = {
    id: 10,
    dispatch_number: 'REM-10',
    status: 'delivered',
    subtype: 'customer_delivery',
    reason: 'sale',
    customer_id: 42,
    customer_name: 'Tienda La 14',
    customer_tax_id: '900123',
    customer_address: { address_line1: 'Calle 1 # 2-3', city: 'Cali' },
    dispatch_location_id: 3,
  };
  const RETURN_NOTE = {
    id: 20,
    dispatch_number: 'REM-20',
    status: 'received',
    subtype: 'customer_return',
    reason: 'defective',
    customer_id: 42,
    customer_name: 'Tienda La 14',
    customer_tax_id: '900123',
    related_dispatch_id: ORIGINAL.id,
    to_location_id: 3,
    dispatch_note_items: [
      // restocked unit
      { product_id: 1, product_variant_id: null, location_id: 3, dispatched_quantity: 2 },
      // discarded (damaged) unit — the customer is still owed it
      { product_id: 2, product_variant_id: 9, location_id: null, dispatched_quantity: 1 },
    ],
  };

  let prisma: any;
  let tx: any;
  let numbers: any;
  let service: ReturnReplacementService;

  /** Wire the chain lookups for a given stop / existing replacement. */
  function wire(
    client: any,
    opts: {
      stop?: { status: string; partial_collection_mode: string | null } | null;
      replacement?: { id: number; dispatch_number: string; status: string } | null;
      returnNote?: any;
    },
  ) {
    const returnNote = opts.returnNote ?? RETURN_NOTE;
    client.dispatch_notes.findFirst.mockImplementation(async ({ where }: any) => {
      if (where.related_dispatch_id === returnNote.id) {
        return opts.replacement ?? null;
      }
      if (where.id === returnNote.id) return returnNote;
      if (where.id === ORIGINAL.id) return ORIGINAL;
      return null;
    });
    client.dispatch_route_stops.findFirst.mockImplementation(async ({ where }: any) => {
      if (where.return_dispatch_note_id === returnNote.id) {
        return opts.stop === undefined
          ? { status: 'partial', partial_collection_mode: 'full' }
          : opts.stop;
      }
      // original → its partial stop
      if (where.dispatch_note_id === ORIGINAL.id) {
        return { return_dispatch_note_id: returnNote.id };
      }
      return null;
    });
  }

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE_ID, user_id: USER_ID } as any);

    tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: RETURN_NOTE.id }]),
      dispatch_notes: {
        findFirst: jest.fn(),
        create: jest.fn(async ({ data }: any) => ({
          id: 30,
          dispatch_number: data.dispatch_number,
          status: data.status,
        })),
      },
      dispatch_route_stops: { findFirst: jest.fn() },
    };
    prisma = {
      dispatch_notes: { findFirst: jest.fn() },
      dispatch_route_stops: { findFirst: jest.fn() },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    numbers = { generateNextNumber: jest.fn().mockResolvedValue('REM-30') };
    service = new ReturnReplacementService(prisma, numbers);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('recaudo del TOTAL (el cliente pagó todo)', () => {
    beforeEach(() => {
      wire(prisma, {});
      wire(tx, {});
    });

    it('el detalle de la devolución ofrece la reposición con la trazabilidad', async () => {
      const view = await service.describe({
        id: RETURN_NOTE.id,
        subtype: 'customer_return',
        reason: 'defective',
        related_dispatch_id: ORIGINAL.id,
      });

      expect(view).toEqual({
        role: 'return',
        original: { id: 10, dispatch_number: 'REM-10', status: 'delivered' },
        return_note: { id: 20, dispatch_number: 'REM-20', status: 'received' },
        replacement: null,
        can_create: true,
        blocked_reason: null,
        message: null,
      });
    });

    it('el detalle de la remisión original también la ofrece', async () => {
      const view = await service.describe({
        id: ORIGINAL.id,
        subtype: 'customer_delivery',
        reason: 'sale',
        related_dispatch_id: null,
      });

      expect(view?.role).toBe('original');
      expect(view?.return_note?.id).toBe(RETURN_NOTE.id);
      expect(view?.can_create).toBe(true);
    });

    it('crea la reposición en borrador a $0, ligada a la devolución, con todos los ítems devueltos', async () => {
      const out = await service.create(RETURN_NOTE.id);

      // eligibility re-checked with the return row locked
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(numbers.generateNextNumber).toHaveBeenCalledWith(STORE_ID, tx);

      const data = tx.dispatch_notes.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        store_id: STORE_ID,
        dispatch_number: 'REM-30',
        status: 'draft',
        direction: 'outbound',
        subtype: 'customer_delivery',
        reason: 'replacement_shipment',
        customer_id: 42,
        customer_address: ORIGINAL.customer_address,
        related_dispatch_id: RETURN_NOTE.id,
        dispatch_location_id: 3,
        subtotal_amount: 0,
        discount_amount: 0,
        tax_amount: 0,
        shipping_cost: 0,
        grand_total: 0,
        created_by_user_id: USER_ID,
      });
      // standalone: no order link, so no new sale / no order balance touched
      expect(data.order_id).toBeUndefined();
      expect(data.invoice_id).toBeUndefined();
      expect(data.dispatch_note_items.create).toEqual([
        {
          product_id: 1,
          product_variant_id: null,
          location_id: 3,
          ordered_quantity: 2,
          dispatched_quantity: 2,
          unit_price: 0,
          discount_amount: 0,
          tax_amount: 0,
          total_price: 0,
        },
        {
          product_id: 2,
          product_variant_id: 9,
          location_id: 3, // falls back to the original's dispatch location
          ordered_quantity: 1,
          dispatched_quantity: 1,
          unit_price: 0,
          discount_amount: 0,
          tax_amount: 0,
          total_price: 0,
        },
      ]);
      expect(data.notes).toContain('REM-20');
      expect(data.notes).toContain('REM-10');

      expect(out).toEqual({
        replacement: { id: 30, dispatch_number: 'REM-30', status: 'draft' },
        return_note: { id: 20, dispatch_number: 'REM-20' },
        original: { id: 10, dispatch_number: 'REM-10' },
      });
    });

    it('desde la remisión original crea la misma reposición', async () => {
      await service.create(ORIGINAL.id);

      const data = tx.dispatch_notes.create.mock.calls[0][0].data;
      expect(data.related_dispatch_id).toBe(RETURN_NOTE.id);
      expect(data.grand_total).toBe(0);
    });

    it('la reposición muestra de qué devolución y remisión viene, sin ofrecer otra', async () => {
      const replacement = { id: 30, dispatch_number: 'REM-30', status: 'draft' };
      wire(prisma, { replacement });

      const view = await service.describe({
        id: 30,
        subtype: 'customer_delivery',
        reason: 'replacement_shipment',
        related_dispatch_id: RETURN_NOTE.id,
      });

      expect(view).toMatchObject({
        role: 'replacement',
        original: { id: 10 },
        return_note: { id: 20 },
        replacement: { id: 30 },
        can_create: false,
      });
    });
  });

  describe('recaudo de SOLO lo entregado', () => {
    beforeEach(() => {
      const stop = { status: 'partial', partial_collection_mode: 'delivered_only' };
      wire(prisma, { stop });
      wire(tx, { stop });
    });

    it('el detalle muestra la acción no disponible con el motivo', async () => {
      const view = await service.describe({
        id: RETURN_NOTE.id,
        subtype: 'customer_return',
        reason: 'defective',
        related_dispatch_id: ORIGINAL.id,
      });

      expect(view).toMatchObject({
        role: 'return',
        can_create: false,
        blocked_reason: 'collected_delivered_only',
        message: RETURN_REPLACEMENT_MESSAGES.collected_delivered_only,
      });
    });

    it('la API rechaza crear la reposición (400) y no escribe nada', async () => {
      await expect(service.create(RETURN_NOTE.id)).rejects.toMatchObject({
        status: 400,
        response: {
          error_code: 'DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED',
          message: RETURN_REPLACEMENT_MESSAGES.collected_delivered_only,
        },
      });
      expect(tx.dispatch_notes.create).not.toHaveBeenCalled();
      expect(numbers.generateNextNumber).not.toHaveBeenCalled();
    });
  });

  it('una devolución que ya tiene reposición activa no crea otra', async () => {
    const replacement = { id: 30, dispatch_number: 'REM-30', status: 'confirmed' };
    wire(prisma, { replacement });
    wire(tx, { replacement });

    await expect(service.create(RETURN_NOTE.id)).rejects.toMatchObject({
      response: { message: RETURN_REPLACEMENT_MESSAGES.already_replaced },
    });
    expect(tx.dispatch_notes.create).not.toHaveBeenCalled();
  });

  it('una devolución manual (sin parada parcial) no muestra la acción y la API la rechaza', async () => {
    wire(prisma, { stop: null });

    await expect(
      service.describe({
        id: RETURN_NOTE.id,
        subtype: 'customer_return',
        reason: 'defective',
        related_dispatch_id: ORIGINAL.id,
      }),
    ).resolves.toBeNull();

    wire(tx, { stop: null });
    await expect(service.create(RETURN_NOTE.id)).rejects.toMatchObject({
      response: { message: RETURN_REPLACEMENT_MESSAGES.not_from_partial_delivery },
    });
    expect(tx.dispatch_notes.create).not.toHaveBeenCalled();
  });

  it('una remisión de venta sin devolución no forma parte del flujo', async () => {
    prisma.dispatch_route_stops.findFirst.mockResolvedValue(null);

    await expect(
      service.describe({
        id: 99,
        subtype: 'customer_delivery',
        reason: 'sale',
        related_dispatch_id: null,
      }),
    ).resolves.toBeNull();
  });
});

describe('evaluateReturnReplacement', () => {
  const fullStop = { status: 'partial', partial_collection_mode: 'full' };

  it.each([
    ['confirmed', fullStop, null, true, null],
    ['received', fullStop, null, true, null],
    ['received', { ...fullStop, partial_collection_mode: 'delivered_only' }, null, false, 'collected_delivered_only'],
    ['received', { ...fullStop, partial_collection_mode: null }, null, false, 'collected_delivered_only'],
    ['received', null, null, false, 'not_from_partial_delivery'],
    ['received', { ...fullStop, status: 'delivered' }, null, false, 'not_from_partial_delivery'],
    ['voided', fullStop, null, false, 'return_not_active'],
    ['draft', fullStop, null, false, 'return_not_active'],
    ['received', fullStop, { id: 1, dispatch_number: 'R' }, false, 'already_replaced'],
  ])(
    'return %s / stop %j / replacement %j → %s (%s)',
    (return_status, origin_stop, active_replacement, can_create, blocked_reason) => {
      expect(
        evaluateReturnReplacement({
          return_status: return_status as string,
          origin_stop: origin_stop as any,
          active_replacement: active_replacement as any,
        }),
      ).toEqual({ can_create, blocked_reason });
    },
  );
});
