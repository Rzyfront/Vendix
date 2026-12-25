import { RequestContextService } from '@common/context/request-context.service';
import { ReturnReplacementService } from './return-replacement.service';
import {
  NOT_ANNEXED_REPLACEMENT_WHERE,
  RETURN_REPLACEMENT_MESSAGES,
  evaluateReturnReplacement,
  isAnnexedReplacementNote,
  looksLikeAnnexedReplacement,
  replacementOrderMarker,
  userMayCreateOrders,
} from './utils/return-replacement.util';

/**
 * QUI-1127 fase 2 — reuse a partial-delivery return to ship the replacement.
 * Rafael (7-dic): the admin picks the destination — annexed to the original
 * order (default), a new sales order, or a standalone $0 remisión.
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
    currency: 'COP',
    order_id: 500,
  };
  const ORDER = {
    id: 500,
    order_number: 'ORD-500',
    state: 'finished',
    currency: 'COP',
    shipping_address_id: 77,
  };
  const ORDER_ITEMS = [
    { product_id: 1, product_variant_id: null, product_name: 'Arroz 1 kg', variant_sku: null, unit_price: 4200 },
    { product_id: 2, product_variant_id: 9, product_name: 'Aceite 1 L', variant_sku: 'AC-1', unit_price: 9800 },
  ];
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
  let ordersService: any;
  let moduleRef: any;
  let service: ReturnReplacementService;

  /** Wire the chain lookups for a given stop / existing replacement. */
  function wire(
    client: any,
    opts: {
      stop?: { status: string; partial_collection_mode: string | null } | null;
      replacement?: { id: number; dispatch_number: string; status: string; order_id?: number | null } | null;
      replacementOrder?: { id: number; order_number: string; state: string } | null;
      returnNote?: any;
      original?: any;
    },
  ) {
    const returnNote = opts.returnNote ?? RETURN_NOTE;
    const original = opts.original ?? ORIGINAL;
    client.dispatch_notes.findFirst.mockImplementation(async ({ where }: any) => {
      if (where.related_dispatch_id === returnNote.id) {
        return opts.replacement ?? null;
      }
      if (where.id === returnNote.id) return returnNote;
      if (where.id === original.id) return original;
      return null;
    });
    client.orders.findFirst.mockImplementation(async ({ where }: any) => {
      if (where.internal_notes) {
        expect(where.internal_notes.contains).toBe(replacementOrderMarker(returnNote.id));
        expect(where.state).toEqual({ notIn: ['cancelled', 'refunded'] });
        return opts.replacementOrder ?? null;
      }
      return where.id === ORDER.id ? ORDER : null;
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
      orders: { findFirst: jest.fn() },
      order_items: { findMany: jest.fn().mockResolvedValue(ORDER_ITEMS) },
      dispatch_note_items: { findMany: jest.fn().mockResolvedValue([]) },
      products: {
        findMany: jest.fn().mockResolvedValue([
          { id: 1, name: 'Arroz', base_price: 4000 },
          { id: 2, name: 'Aceite', base_price: 9000 },
        ]),
      },
    };
    prisma = {
      dispatch_notes: { findFirst: jest.fn() },
      dispatch_route_stops: { findFirst: jest.fn() },
      orders: { findFirst: jest.fn() },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    numbers = { generateNextNumber: jest.fn().mockResolvedValue('REM-30') };
    ordersService = {
      create: jest.fn(async () => ({ id: 600, order_number: 'ORD-600', state: 'created' })),
    };
    moduleRef = { get: jest.fn(() => ordersService) };
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(USER_ID);
    service = new ReturnReplacementService(prisma, numbers, moduleRef, {} as never);
    jest.spyOn(service as any, 'ordersService').mockResolvedValue(ordersService);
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

      const free = { available: true, free_of_charge: true, blocked_reason: null, message: null };
      expect(view).toEqual({
        role: 'return',
        original: { id: 10, dispatch_number: 'REM-10', status: 'delivered' },
        return_note: { id: 20, dispatch_number: 'REM-20', status: 'received' },
        replacement: null,
        replacement_order: null,
        original_order: { id: 500, order_number: 'ORD-500', state: 'finished' },
        can_create: true,
        destinations: { original_order: free, new_order: free, standalone: free },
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

    it('por defecto anexa la reposición en borrador a $0 a la orden original, ligada a la devolución, con todos los ítems devueltos', async () => {
      const out = await service.create(RETURN_NOTE.id);

      // eligibility re-checked with the return and its order locked
      expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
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
      // annexed to the original order: shows in its detail, no new sale/invoice
      expect(data.order_id).toBe(ORDER.id);
      expect(data.currency).toBe('COP');
      expect(data.invoice_id).toBeUndefined();
      expect(ordersService.create).not.toHaveBeenCalled();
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
      expect(data.notes).toContain('ORD-500');

      expect(out).toEqual({
        destination: 'original_order',
        replacement: { id: 30, dispatch_number: 'REM-30', status: 'draft' },
        order: { id: 500, order_number: 'ORD-500', state: 'finished' },
        return_note: { id: 20, dispatch_number: 'REM-20' },
        original: { id: 10, dispatch_number: 'REM-10' },
      });
    });

    it('como remisión suelta crea la reposición a $0 sin orden (comportamiento anterior)', async () => {
      const out = await service.create(RETURN_NOTE.id, 'standalone');

      const data = tx.dispatch_notes.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        reason: 'replacement_shipment',
        related_dispatch_id: RETURN_NOTE.id,
        grand_total: 0,
        order_id: null,
      });
      expect(data.notes).not.toContain('ORD-500');
      expect(out).toMatchObject({ destination: 'standalone', order: null });
      expect(ordersService.create).not.toHaveBeenCalled();
    });

    it('a una orden de venta nueva crea la orden del mismo cliente con las líneas en $0 y la referencia a la devolución', async () => {
      const out = await service.create(RETURN_NOTE.id, 'new_order');

      expect(tx.dispatch_notes.create).not.toHaveBeenCalled();
      const [dto, user] = ordersService.create.mock.calls[0];
      expect(user).toBe(USER_ID);
      expect(dto).toMatchObject({
        customer_id: 42,
        delivery_type: 'home_delivery',
        subtotal: 0,
        total_amount: 0,
        currency: 'COP',
        shipping_address_id: 77,
      });
      expect(dto.internal_notes).toContain(replacementOrderMarker(RETURN_NOTE.id));
      expect(dto.internal_notes).toContain('ORD-500');
      expect(dto.items).toEqual([
        expect.objectContaining({
          product_id: 1,
          product_name: 'Arroz 1 kg',
          quantity: 2,
          unit_price: 0,
          total_price: 0,
          is_price_overridden: true,
          price_override_reason: 'Reposición sin cobro de la devolución REM-20',
        }),
        expect.objectContaining({
          product_id: 2,
          product_variant_id: 9,
          variant_sku: 'AC-1',
          quantity: 1,
          unit_price: 0,
          total_price: 0,
        }),
      ]);
      expect(out).toEqual({
        destination: 'new_order',
        replacement: null,
        order: { id: 600, order_number: 'ORD-600', state: 'created' },
        free_of_charge: true,
        return_note: { id: 20, dispatch_number: 'REM-20' },
        original: { id: 10, dispatch_number: 'REM-10' },
      });
    });

    it('una orden de venta de reposición activa bloquea crear otra reposición', async () => {
      const replacementOrder = { id: 600, order_number: 'ORD-600', state: 'created' };
      wire(prisma, { replacementOrder });
      wire(tx, { replacementOrder });

      const view = await service.describe({
        id: RETURN_NOTE.id,
        subtype: 'customer_return',
        reason: 'defective',
        related_dispatch_id: ORIGINAL.id,
      });
      expect(view).toMatchObject({
        can_create: false,
        blocked_reason: 'already_replaced',
        replacement_order: { id: 600, order_number: 'ORD-600' },
      });
      await expect(service.create(RETURN_NOTE.id, 'new_order')).rejects.toMatchObject({
        response: { message: RETURN_REPLACEMENT_MESSAGES.already_replaced },
      });
      expect(ordersService.create).not.toHaveBeenCalled();
    });

    it('si la remisión original no tiene orden, anexar a la orden original no está disponible', async () => {
      const original = { ...ORIGINAL, order_id: null };
      wire(prisma, { original });
      wire(tx, { original });

      const view = await service.describe({
        id: RETURN_NOTE.id,
        subtype: 'customer_return',
        reason: 'defective',
        related_dispatch_id: ORIGINAL.id,
      });
      expect(view?.destinations?.original_order).toEqual({
        available: false,
        free_of_charge: true,
        blocked_reason: 'no_original_order',
        message: RETURN_REPLACEMENT_MESSAGES.no_original_order,
      });
      expect(view?.destinations?.standalone.available).toBe(true);
      expect(view).toMatchObject({ can_create: true, blocked_reason: null, original_order: null });

      await expect(service.create(RETURN_NOTE.id)).rejects.toMatchObject({
        response: { message: RETURN_REPLACEMENT_MESSAGES.no_original_order },
      });
      expect(tx.dispatch_notes.create).not.toHaveBeenCalled();
    });

    it('desde la remisión original crea la misma reposición', async () => {
      await service.create(ORIGINAL.id);

      const data = tx.dispatch_notes.create.mock.calls[0][0].data;
      expect(data.related_dispatch_id).toBe(RETURN_NOTE.id);
      expect(data.grand_total).toBe(0);
    });

    it('la reposición muestra de qué devolución y remisión viene y a qué orden quedó anexada, sin ofrecer otra', async () => {
      const replacement = { id: 30, dispatch_number: 'REM-30', status: 'draft', order_id: ORDER.id };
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
        replacement_order: { id: 500, order_number: 'ORD-500' },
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

    it('el detalle solo ofrece la orden de venta nueva, cobrada, con el motivo', async () => {
      const view = await service.describe({
        id: RETURN_NOTE.id,
        subtype: 'customer_return',
        reason: 'defective',
        related_dispatch_id: ORIGINAL.id,
      });

      const blocked = {
        available: false,
        free_of_charge: true,
        blocked_reason: 'collected_delivered_only',
        message: RETURN_REPLACEMENT_MESSAGES.collected_delivered_only,
      };
      expect(view).toMatchObject({
        role: 'return',
        can_create: true,
        blocked_reason: 'collected_delivered_only',
        message: RETURN_REPLACEMENT_MESSAGES.collected_delivered_only,
        destinations: {
          original_order: blocked,
          standalone: blocked,
          new_order: { available: true, free_of_charge: false, blocked_reason: null, message: null },
        },
      });
    });

    it('a una orden de venta nueva lleva los productos al precio de la venta original (venta normal)', async () => {
      const out = await service.create(RETURN_NOTE.id, 'new_order');

      const [dto] = ordersService.create.mock.calls[0];
      expect(dto.items).toEqual([
        expect.objectContaining({ product_id: 1, quantity: 2, unit_price: 4200, total_price: 8400 }),
        expect.objectContaining({ product_id: 2, quantity: 1, unit_price: 9800, total_price: 9800 }),
      ]);
      expect(dto.items[0].is_price_overridden).toBeUndefined();
      expect(dto).toMatchObject({ subtotal: 18200, total_amount: 18200 });
      expect(dto.notes).toContain('venta normal');
      expect(out).toMatchObject({ destination: 'new_order', free_of_charge: false });
      expect(tx.dispatch_notes.create).not.toHaveBeenCalled();
    });

    it.each(['original_order', 'standalone'] as const)(
      'la API rechaza la reposición sin cobro en %s (400) y no escribe nada',
      async (destination) => {
        await expect(service.create(RETURN_NOTE.id, destination)).rejects.toMatchObject({
          status: 400,
          response: {
            error_code: 'DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED',
            message: RETURN_REPLACEMENT_MESSAGES.collected_delivered_only,
          },
        });
        expect(tx.dispatch_notes.create).not.toHaveBeenCalled();
        expect(ordersService.create).not.toHaveBeenCalled();
      },
    );

    it('la API rechaza crear la reposición por defecto (400) y no escribe nada', async () => {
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

  it.each([
    ['draft', false],
    ['accepted', false],
    ['rejected', false],
    ['voided', true],
    ['cancelled', true],
  ])('QUI-1383: con una nota crédito «%s», reponer sin cobrar = %s', async (status, available) => {
    wire(prisma, { returnNote: { ...RETURN_NOTE, return_resolution: { credit_note: { status } } } });
    const view = await service.describe({
      id: RETURN_NOTE.id,
      subtype: 'customer_return',
      reason: null,
      related_dispatch_id: ORIGINAL.id,
    });
    expect(view!.destinations.original_order.available).toBe(available);
    if (!available) expect(view!.blocked_reason).toBe('credited');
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

describe('reposición anexada a la orden original (predicado compartido)', () => {
  it('reconoce la reposición de una devolución sin líneas de la orden', () => {
    const note = {
      subtype: 'customer_delivery',
      reason: 'replacement_shipment',
      related_dispatch_id: 20,
      dispatch_note_items: [{ sales_order_item_id: null }],
    };
    expect(looksLikeAnnexedReplacement(note)).toBe(true);
    // a regular from-order remisión with that reason keeps its order effects
    expect(
      looksLikeAnnexedReplacement({ ...note, dispatch_note_items: [{ sales_order_item_id: 5 }] }),
    ).toBe(false);
    expect(looksLikeAnnexedReplacement({ ...note, reason: 'sale' })).toBe(false);
    expect(looksLikeAnnexedReplacement({ ...note, related_dispatch_id: null })).toBe(false);
  });

  it('la consulta exige orden, devolución relacionada y ninguna línea de la orden', async () => {
    const client = { dispatch_notes: { count: jest.fn().mockResolvedValue(1) } };
    await expect(isAnnexedReplacementNote(client, 30)).resolves.toBe(true);
    expect(client.dispatch_notes.count).toHaveBeenCalledWith({
      where: {
        id: 30,
        order_id: { not: null },
        subtype: 'customer_delivery',
        reason: 'replacement_shipment',
        related_dispatch: { is: { subtype: 'customer_return' } },
        dispatch_note_items: { none: { sales_order_item_id: { not: null } } },
      },
    });
    client.dispatch_notes.count.mockResolvedValue(0);
    await expect(isAnnexedReplacementNote(client, 31)).resolves.toBe(false);
  });

  it('la exclusión conserva las remisiones sin motivo (NULL)', () => {
    expect(NOT_ANNEXED_REPLACEMENT_WHERE.OR[0]).toEqual({ reason: null });
  });
});

describe('userMayCreateOrders (destino orden de venta nueva)', () => {
  it('exige el permiso activo de crear órdenes', () => {
    expect(userMayCreateOrders(undefined)).toBe(false);
    expect(userMayCreateOrders({ roles: ['manager'], permissions: [] })).toBe(false);
    expect(
      userMayCreateOrders({ permissions: [{ name: 'store:dispatch_notes:create', status: 'active' }] }),
    ).toBe(false);
    expect(
      userMayCreateOrders({ permissions: [{ name: 'store:orders:create', status: 'inactive' }] }),
    ).toBe(false);
    expect(
      userMayCreateOrders({ permissions: [{ name: 'store:orders:create', status: 'active' }] }),
    ).toBe(true);
    expect(userMayCreateOrders({ roles: ['super_admin'] })).toBe(true);
  });
});
