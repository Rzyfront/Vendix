import { OrderHistoryService } from './order-history.service';
import { toOrderAuditSnapshot } from './order-audit-diff.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';

describe('OrderHistoryService', () => {
  let service: OrderHistoryService;
  let mockTx: {
    order_events: { create: jest.Mock };
  };
  let mockStorePrisma: {
    order_events: { create: jest.Mock; findMany: jest.Mock };
  };

  beforeEach(() => {
    mockTx = {
      order_events: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    };
    mockStorePrisma = {
      order_events: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    service = new OrderHistoryService(mockStorePrisma as unknown as StorePrismaService);

    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined);
    jest.spyOn(RequestContextService, 'getRequestId').mockReturnValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // QUI-1396 — varias filas de un toque en una sola escritura.
  describe('recordMany', () => {
    const events = [101, 102].map((orderItemId) => ({
      orderId: 10,
      storeId: 5,
      organizationId: 3,
      type: 'item_ready' as const,
      orderItemId,
      payload: { station_name: 'Barra' },
    }));

    it('escribe las mismas filas que record() una por una, en orden', async () => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(42);
      jest.spyOn(RequestContextService, 'getRequestId').mockReturnValue('req-1');
      const createMany = jest.fn().mockResolvedValue({ count: 2 });

      for (const event of events) await service.record(mockTx as any, event);
      await service.recordMany({ order_events: { createMany } } as any, events);

      expect(createMany).toHaveBeenCalledTimes(1);
      expect(createMany.mock.calls[0][0].data).toEqual(
        mockTx.order_events.create.mock.calls.map(([{ data }]) => data),
      );
      expect(createMany.mock.calls[0][0].data[0]).toMatchObject({ actor_user_id: 42, order_item_id: 101 });
    });

    it('sin eventos no escribe', async () => {
      const createMany = jest.fn();
      await service.recordMany({ order_events: { createMany } } as any, []);
      expect(createMany).not.toHaveBeenCalled();
    });
  });

  describe('record', () => {
    it('escribe el actor y el request_id desde RequestContextService cuando hay contexto', async () => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(42);
      jest.spyOn(RequestContextService, 'getRequestId').mockReturnValue('req-123');

      await service.record(mockTx as any, {
        orderId: 10,
        storeId: 5,
        type: 'payment_registered',
        amount: 100,
      });

      expect(mockTx.order_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          order_id: 10,
          store_id: 5,
          event_type: 'payment_registered',
          actor_user_id: 42,
          actor_source: 'http',
          request_id: 'req-123',
        }),
      });
    });

    it('QUI-1357: con actorUnknown no atribuye el cambio al usuario de la sesión', async () => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(42);

      await service.record(mockTx as any, {
        orderId: 10,
        storeId: 5,
        type: 'item_price_overridden',
        actorUserId: null,
        actorUnknown: true,
      });

      expect(mockTx.order_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ actor_user_id: null, actor_label: null }),
      });
    });

    it('sin contexto de request escribe actor_user_id null con el source dado por el llamador', async () => {
      await service.record(mockTx as any, {
        orderId: 10,
        storeId: 5,
        type: 'payment_cancelled',
        source: 'webhook',
      });

      expect(mockTx.order_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          actor_user_id: null,
          actor_source: 'webhook',
        }),
      });
    });

    it('sin contexto y sin source explícito cae a system', async () => {
      await service.record(mockTx as any, {
        orderId: 10,
        storeId: 5,
        type: 'invoice_issued',
      });

      expect(mockTx.order_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          actor_user_id: null,
          actor_source: 'system',
        }),
      });
    });

    it('state_changed con from_state === to_state no escribe y retorna null', async () => {
      const result = await service.record(mockTx as any, {
        orderId: 10,
        storeId: 5,
        type: 'state_changed',
        fromState: 'processing',
        toState: 'processing',
      });

      expect(result).toBeNull();
      expect(mockTx.order_events.create).not.toHaveBeenCalled();
    });

    it('state_changed con from_state distinto de to_state sí escribe', async () => {
      await service.record(mockTx as any, {
        orderId: 10,
        storeId: 5,
        type: 'state_changed',
        fromState: 'processing',
        toState: 'shipped',
      });

      expect(mockTx.order_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          from_state: 'processing',
          to_state: 'shipped',
        }),
      });
    });

    it('store_id siempre viaja explícito en el data, sin depender del scoping del tx', async () => {
      // Contexto con un usuario de OTRA tienda: si `record` confiara en el
      // scoping automático del tx (que en el patrón real de Vendix ni
      // siquiera existe: $transaction entrega el baseClient sin scope), esta
      // prueba fallaría porque el store_id escrito no sería el explícito.
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(1);

      await service.record(mockTx as any, {
        orderId: 10,
        storeId: 5,
        type: 'shipping_assigned',
      });

      expect(mockTx.order_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ store_id: 5 }),
      });
    });

    it('acepta el StorePrismaService scopeado como tx además del cliente de transacción', async () => {
      await service.record(mockStorePrisma as any, {
        orderId: 10,
        storeId: 5,
        type: 'customer_changed',
      });

      expect(mockStorePrisma.order_events.create).toHaveBeenCalled();
    });
  });

  describe('actor inmutable (actor_label / actor_type)', () => {
    const userTx = (user: Record<string, unknown> | null) => ({
      order_events: { create: jest.fn().mockResolvedValue({ id: 1 }) },
      users: { findUnique: jest.fn().mockResolvedValue(user) },
    });

    it('congela el nombre del usuario interno al momento del evento', async () => {
      const tx = userTx({
        id: 42, first_name: 'Ana', last_name: 'Pérez', email: 'ana@x.co',
        user_roles: [{ roles: { name: 'owner' } }],
      });
      await service.record(tx as any, { orderId: 10, storeId: 5, type: 'payment_registered', actorUserId: 42 });
      expect(tx.users.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 42 } }));
      expect(tx.order_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ actor_user_id: 42, actor_label: 'Ana Pérez', actor_type: 'user' }),
      });
    });

    it('un usuario con solo el rol customer queda como cliente', async () => {
      const tx = userTx({
        id: 9, first_name: 'Luis', last_name: null, email: 'luis@x.co',
        user_roles: [{ roles: { name: 'customer' } }],
      });
      await service.record(tx as any, { orderId: 10, storeId: 5, type: 'order_scheduled', actorUserId: 9 });
      expect(tx.order_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ actor_label: 'Luis', actor_type: 'customer' }),
      });
    });

    it('sin nombre usa el email', async () => {
      const tx = userTx({ id: 3, first_name: ' ', last_name: null, email: 'solo@x.co', user_roles: [] });
      await service.record(tx as any, { orderId: 10, storeId: 5, type: 'invoice_issued', actorUserId: 3 });
      expect(tx.order_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ actor_label: 'solo@x.co', actor_type: 'user' }),
      });
    });

    it('sin persona: actor_type system y etiqueta null (la UI muestra el origen)', async () => {
      const tx = userTx(null);
      await service.record(tx as any, { orderId: 10, storeId: 5, type: 'payment_cancelled', source: 'webhook' });
      expect(tx.users.findUnique).not.toHaveBeenCalled();
      expect(tx.order_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ actor_user_id: null, actor_label: null, actor_type: 'system' }),
      });
    });

    it('cliente invitado sin cuenta: la etiqueta explícita (alias) queda como cliente', async () => {
      const tx = userTx(null);
      await service.record(tx as any, {
        orderId: 10, storeId: 5, type: 'order_scheduled', actorLabel: 'Invitada Rosa', actorType: 'customer',
      });
      expect(tx.users.findUnique).not.toHaveBeenCalled();
      expect(tx.order_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ actor_user_id: null, actor_label: 'Invitada Rosa', actor_type: 'customer' }),
      });
    });
  });

  describe('listForOrder', () => {
    it('consulta order_events por order_id, orden cronológico ascendente (id desempata), con el actor', async () => {
      await service.listForOrder(10);

      expect(mockStorePrisma.order_events.findMany).toHaveBeenCalledWith({
        where: { order_id: 10 },
        orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
        include: {
          users: { select: { id: true, first_name: true, last_name: true } },
        },
      });
    });
  });

  describe('historial append-only', () => {
    it('el servicio no expone ninguna operación para editar ni borrar eventos', () => {
      const methods = Object.getOwnPropertyNames(OrderHistoryService.prototype);
      expect(methods.filter((m) => /update|delete|remove|upsert|edit/i.test(m))).toEqual([]);
    });

    it('ningún método escribe en order_events con update/delete', async () => {
      const tx = {
        order_events: {
          create: jest.fn().mockResolvedValue({ id: 1 }),
          update: jest.fn(),
          updateMany: jest.fn(),
          delete: jest.fn(),
          deleteMany: jest.fn(),
          upsert: jest.fn(),
        },
        orders: { findUnique: jest.fn().mockResolvedValue(orderRow({ notes: 'b' })) },
      };
      await service.record(tx as any, { orderId: 10, storeId: 5, type: 'order_updated' });
      await service.recordChanges(tx as any, {
        orderId: 10,
        storeId: 5,
        before: toOrderAuditSnapshot(orderRow({ notes: 'a' })),
        origin: 'order_update',
      });
      for (const op of ['update', 'updateMany', 'delete', 'deleteMany', 'upsert'] as const) {
        expect(tx.order_events[op]).not.toHaveBeenCalled();
      }
    });
  });

  describe('snapshot', () => {
    it('lock: true bloquea la fila de la orden antes de leer la foto', async () => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 10 }]),
        orders: { findUnique: jest.fn().mockResolvedValue(orderRow()) },
      };

      const snap = await service.snapshot(tx as any, 10, { lock: true });

      expect(snap).not.toBeNull();
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      const [strings, orderId] = tx.$queryRaw.mock.calls[0];
      expect(strings.join('?')).toMatch(/FROM orders WHERE id = \? FOR UPDATE/);
      expect(orderId).toBe(10);
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.orders.findUnique.mock.invocationCallOrder[0],
      );
    });

    it('sin lock no bloquea (la foto "después" corre con la fila ya bloqueada)', async () => {
      const tx = {
        $queryRaw: jest.fn(),
        orders: { findUnique: jest.fn().mockResolvedValue(orderRow()) },
      };

      await service.snapshot(tx as any, 10);

      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });
  });

  describe('recordChanges', () => {
    const makeTx = (afterRow: Record<string, unknown>) => ({
      order_events: { create: jest.fn().mockResolvedValue({ id: 1 }) },
      orders: { findUnique: jest.fn().mockResolvedValue(afterRow) },
    });

    it('notas internas: un order_updated con valor anterior/nuevo, autor y origen, en el mismo tx', async () => {
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(42);
      const tx = makeTx(orderRow({ internal_notes: 'Nueva' }));

      const written = await service.recordChanges(tx as any, {
        orderId: 10,
        storeId: 5,
        organizationId: 3,
        before: toOrderAuditSnapshot(orderRow({ internal_notes: 'Vieja' })),
        origin: 'order_update',
      });

      expect(written).toBe(1);
      expect(tx.orders.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 10 } }),
      );
      expect(tx.order_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          order_id: 10,
          store_id: 5,
          organization_id: 3,
          event_type: 'order_updated',
          actor_user_id: 42,
          actor_source: 'http',
          payload: {
            origin: 'order_update',
            changes: [{ field: 'internal_notes', from: 'Vieja', to: 'Nueva' }],
          },
        }),
      });
      expect(mockStorePrisma.order_events.create).not.toHaveBeenCalled();
    });

    it('ítems: alta, baja y cambio de cantidad/precio con el detalle del ítem', async () => {
      const before = toOrderAuditSnapshot(
        orderRow({
          order_items: [
            item({ id: 1 }),
            item({ id: 2, product_id: 20, product_name: 'Gaseosa', total_price: 4000 }),
          ],
        }),
      );
      const tx = makeTx(
        orderRow({
          order_items: [
            item({ id: 1, quantity: 2, unit_price: 14000, total_price: 28000 }),
            item({ id: 3, product_id: 30, product_name: 'Papas', total_price: 6000 }),
          ],
        }),
      );

      const written = await service.recordChanges(tx as any, {
        orderId: 10,
        storeId: 5,
        before,
        origin: 'order_editor',
        actorUserId: 7,
        reason: 'Cliente cambió el pedido',
      });

      expect(written).toBe(3);
      const rows = tx.order_events.create.mock.calls.map((c: any[]) => c[0].data);
      expect(rows.map((r: any) => r.event_type)).toEqual(['item_added', 'item_removed', 'item_updated']);
      expect(rows[0]).toEqual(
        expect.objectContaining({
          order_item_id: 3,
          actor_user_id: 7,
          payload: expect.objectContaining({ product_name: 'Papas', origin: 'order_editor' }),
        }),
      );
      expect(rows[1].payload).toEqual(
        expect.objectContaining({ product_name: 'Gaseosa', reason: 'Cliente cambió el pedido' }),
      );
      expect(rows[2].payload.changes).toEqual([
        { field: 'quantity', from: 1, to: 2 },
        { field: 'unit_price', from: 15000, to: 14000 },
        { field: 'total_price', from: 15000, to: 28000 },
      ]);
    });

    it('resuelve el actor una sola vez para todos los eventos de la edición', async () => {
      const before = toOrderAuditSnapshot(orderRow({ internal_notes: 'A', order_items: [item({ id: 1 })] }));
      const tx = {
        ...makeTx(orderRow({ internal_notes: 'B', order_items: [item({ id: 1, quantity: 3 })] })),
        users: {
          findUnique: jest.fn().mockResolvedValue({
            id: 7, first_name: 'Ana', last_name: 'Pérez', email: null, user_roles: [{ roles: { name: 'manager' } }],
          }),
        },
      };
      const written = await service.recordChanges(tx as any, {
        orderId: 10, storeId: 5, before, origin: 'order_editor', actorUserId: 7,
      });
      expect(written).toBe(2);
      expect(tx.users.findUnique).toHaveBeenCalledTimes(1);
      const rows = tx.order_events.create.mock.calls.map((c: any[]) => c[0].data);
      for (const row of rows) {
        expect(row).toEqual(expect.objectContaining({ actor_user_id: 7, actor_label: 'Ana Pérez', actor_type: 'user' }));
      }
    });

    it('congela el nombre legible de las referencias (dirección, método de envío, repartidor, variante)', async () => {
      const before = toOrderAuditSnapshot(
        orderRow({
          shipping_address_id: 1,
          shipping_method_id: 4,
          claimed_by_carrier_user_id: null,
          order_items: [item({ id: 1, product_variant_id: 11 })],
        }),
      );
      const tx = {
        ...makeTx(
          orderRow({
            shipping_address_id: 2,
            shipping_method_id: 5,
            claimed_by_carrier_user_id: 8,
            order_items: [item({ id: 1, product_variant_id: 12 })],
          }),
        ),
        addresses: {
          findMany: jest.fn().mockResolvedValue([
            { id: 1, address_line1: 'Calle 10 # 5-20', address_line2: null, city: 'Bogotá' },
            { id: 2, address_line1: 'Cra 7 # 1-2', address_line2: 'Apto 301', city: 'Cali' },
          ]),
        },
        shipping_methods: {
          findMany: jest.fn().mockResolvedValue([{ id: 4, name: 'Domicilio propio' }, { id: 5, name: 'Rappi' }]),
        },
        users: {
          findMany: jest.fn().mockResolvedValue([{ id: 8, first_name: 'Pedro', last_name: 'Moto', email: null }]),
        },
        product_variants: {
          findMany: jest.fn().mockResolvedValue([{ id: 11, name: 'Talla M', sku: 'M' }, { id: 12, name: null, sku: 'SKU-L' }]),
        },
      };
      await service.recordChanges(tx as any, { orderId: 10, storeId: 5, before, origin: 'order_editor' });
      const rows = tx.order_events.create.mock.calls.map((c: any[]) => c[0].data);
      const orderChanges = rows.find((r: any) => r.event_type === 'order_updated').payload.changes;
      expect(orderChanges).toEqual(
        expect.arrayContaining([
          { field: 'shipping_method_id', from: 4, to: 5, from_label: 'Domicilio propio', to_label: 'Rappi' },
          {
            field: 'shipping_address_id', from: 1, to: 2,
            from_label: 'Calle 10 # 5-20, Bogotá', to_label: 'Cra 7 # 1-2, Apto 301, Cali',
          },
          { field: 'claimed_by_carrier_user_id', from: null, to: 8, to_label: 'Pedro Moto' },
        ]),
      );
      const itemChanges = rows.find((r: any) => r.event_type === 'item_updated').payload.changes;
      expect(itemChanges).toEqual([
        { field: 'product_variant_id', from: 11, to: 12, from_label: 'Talla M', to_label: 'SKU-L' },
      ]);
    });

    it('sin cambios no escribe nada', async () => {
      const tx = makeTx(orderRow());
      const written = await service.recordChanges(tx as any, {
        orderId: 10,
        storeId: 5,
        before: toOrderAuditSnapshot(orderRow()),
        origin: 'order_update',
      });
      expect(written).toBe(0);
      expect(tx.order_events.create).not.toHaveBeenCalled();
    });

    it('sin foto previa no escribe (servicio sin snapshot)', async () => {
      const tx = makeTx(orderRow());
      await expect(
        service.recordChanges(tx as any, { orderId: 10, storeId: 5, before: null, origin: 'order_update' }),
      ).resolves.toBe(0);
      expect(tx.orders.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('findLatestForced', () => {
    it('lee el último state_forced con forced=true de la tienda del contexto', async () => {
      (mockStorePrisma.order_events as any).findFirst = jest.fn().mockResolvedValue(null);
      await service.findLatestForced(10);
      expect((mockStorePrisma.order_events as any).findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            order_id: 10,
            event_type: 'state_forced',
            payload: { path: ['forced'], equals: true },
          },
          orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        }),
      );
    });
  });
});

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    product_id: 10,
    product_name: 'Hamburguesa',
    variant_attributes: null,
    product_variant_id: null,
    quantity: 1,
    unit_price: 15000,
    discount_amount: 0,
    tax_amount_item: 0,
    total_price: 15000,
    notes: null,
    ...overrides,
  };
}

function orderRow(overrides: Record<string, unknown> = {}) {
  return {
    customer_alias: null,
    notes: null,
    internal_notes: null,
    currency: 'COP',
    subtotal_amount: 15000,
    discount_amount: 0,
    tax_amount: 0,
    shipping_cost: 0,
    shipping_tax_amount: 0,
    tip_amount: null,
    grand_total: 15000,
    coupon_code: null,
    delivery_type: 'pickup',
    shipping_method_id: null,
    shipping_rate_id: null,
    shipping_address_id: null,
    billing_address_id: null,
    payment_form: null,
    credit_type: null,
    tip_waiter_id: null,
    estimated_ready_at: null,
    estimated_delivered_at: null,
    claimed_by_carrier_user_id: null,
    order_items: [item()],
    ...overrides,
  };
}
