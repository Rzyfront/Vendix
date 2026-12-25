import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TablesService } from './tables.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from 'src/common/errors';

describe('TablesService — CRUD + floor map (Fase E smoke)', () => {
  let service: TablesService;
  let prismaMock: any;
  let context: any;

  const STORE_ID = 100;

  beforeEach(() => {
    context = {
      store_id: STORE_ID,
      organization_id: 1,
      user_id: 1,
      is_super_admin: false,
    };

    prismaMock = {
      tables: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        count: jest.fn(),
        delete: jest.fn(),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
      table_sessions: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
      },
      bookings: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn((cb: any) => cb(prismaMock)),
      // Líneas de las cuentas abiertas, ya sumadas por situación.
      $queryRaw: jest.fn().mockResolvedValue([]),
    };

    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue(context);

    service = new TablesService(
      prismaMock as any,
      {
        generateDataUrl: jest.fn(),
      } as any,
      {
        push: jest.fn(),
      } as any,
    );
  });

  afterEach(() => jest.clearAllMocks());

  describe('create', () => {
    it('rejects duplicate (store_id, name) with a VendixHttpException', async () => {
      prismaMock.tables.findFirst.mockResolvedValueOnce({
        id: 1,
        name: 'Mesa 1',
      });
      await expect(
        service.create({ name: 'Mesa 1' } as any),
      ).rejects.toBeInstanceOf(VendixHttpException);
    });

    it('creates a row on first occurrence', async () => {
      prismaMock.tables.findFirst.mockResolvedValueOnce(null);
      prismaMock.tables.create.mockResolvedValueOnce({
        id: 99,
        name: 'Mesa 9',
        store_id: STORE_ID,
        status: 'available',
      });
      const result = await service.create({ name: 'Mesa 9' } as any);
      expect(result.id).toBe(99);
      expect(prismaMock.tables.create).toHaveBeenCalled();
    });
  });

  describe('floorMap', () => {
    describe('QUI-1388 — «hoy» de las reservas es el día de la tienda', () => {
      afterEach(() => jest.useRealTimers());

      it.each([
        ['7:30 p. m. en Bogotá', '2026-12-26T00:30:00.000Z', 'America/Bogota', '2026-12-25'],
        ['pasada la medianoche en Bogotá', '2026-12-26T05:30:00.000Z', 'America/Bogota', '2026-12-26'],
        ['pasada la medianoche en Madrid, con UTC aún en el día anterior', '2026-12-25T23:30:00.000Z', 'Europe/Madrid', '2026-12-26'],
      ])('%s', async (_case, now, timezone, today) => {
        jest.useFakeTimers({ now: new Date(now) });
        prismaMock.store_settings.findFirst.mockResolvedValueOnce({
          settings: {},
          stores: { timezone },
        });
        prismaMock.tables.findMany.mockResolvedValueOnce([
          { id: 1, store_id: STORE_ID, name: 'Mesa 1', status: 'reserved' },
        ]);
        prismaMock.table_sessions.findMany.mockResolvedValueOnce([]);
        // La base compara solo fechas: se aplica el mismo filtro que recibe.
        const tonight = {
          id: 7,
          table_id: 1,
          booking_number: 'R7',
          date: new Date(`${today}T00:00:00.000Z`),
          start_time: '20:30',
          end_time: '22:00',
          status: 'confirmed',
          customer: { id: 3, first_name: 'Familia', last_name: 'Rojas', phone: null },
          product: null,
        };
        const yesterday = {
          ...tonight,
          id: 6,
          date: new Date(tonight.date.getTime() - 86_400_000),
        };
        prismaMock.bookings.findMany.mockImplementationOnce(({ where }: any) =>
          Promise.resolve([yesterday, tonight].filter((b) => b.date >= where.date.gte)),
        );

        const [mesa] = await service.floorMap();

        expect(mesa.pending_bookings?.map((b) => b.id)).toEqual([7]);
        expect(mesa.pending_bookings?.[0].customer?.last_name).toBe('Rojas');
      });
    });

    it('returns tables annotated with effective_status and active session', async () => {
      prismaMock.tables.findMany.mockResolvedValueOnce([
        {
          id: 1,
          store_id: STORE_ID,
          name: 'Mesa 1',
          zone: 'Salón',
          capacity: 4,
          status: 'available',
          pos_x: 0,
          pos_y: 0,
          created_at: new Date(),
          updated_at: new Date(),
        },
        {
          id: 2,
          store_id: STORE_ID,
          name: 'Mesa 2',
          zone: 'Salón',
          capacity: 4,
          status: 'available',
          pos_x: 1,
          pos_y: 0,
          created_at: new Date(),
          updated_at: new Date(),
        },
      ]);
      prismaMock.table_sessions.findMany.mockResolvedValueOnce([
        {
          id: 50,
          table_id: 2,
          order_id: 9001,
          opened_by: 1,
          opener: { id: 1, first_name: 'Ana', last_name: 'Rojas' },
          opened_at: new Date(),
          paid_at: null,
          closed_at: null,
          guest_count: 3,
        },
      ]);

      const map = await service.floorMap();
      expect(map).toHaveLength(2);
      expect(map[0].effective_status).toBe('available');
      expect(map[0].active_session).toBeNull();
      expect(map[1].effective_status).toBe('occupied');
      expect(map[1].active_session?.id).toBe(50);
      expect(map[1].active_session?.waiter).toEqual({ id: 1, first_name: 'Ana', last_name: 'Rojas' });
      expect(prismaMock.table_sessions.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            opener: { select: { id: true, first_name: true, last_name: true } },
          }),
        }),
      );
      expect(prismaMock.table_sessions.findMany).toHaveBeenCalledTimes(1);
    });

    // QUI-1316 — la tarjeta de la mesa muestra a quién pertenece la cuenta.
    it.each([
      [
        'the alias when the table was opened with one',
        { customer_alias: '  Señora de rojo ', users: null },
        'Señora de rojo',
      ],
      [
        'the registered customer name',
        { customer_alias: null, users: { first_name: 'Luisa', last_name: 'Pérez' } },
        'Luisa Pérez',
      ],
      [
        'nothing for consumidor final',
        { customer_alias: null, users: null },
        null,
      ],
    ])('labels the account with %s', async (_case, order, expected) => {
      prismaMock.tables.findMany.mockResolvedValueOnce([{
        id: 4, store_id: STORE_ID, name: 'Mesa 4', zone: null,
        capacity: 4, status: 'occupied', pos_x: null, pos_y: null,
        created_at: null, updated_at: null,
      }]);
      prismaMock.table_sessions.findMany.mockResolvedValueOnce([{
        id: 52, table_id: 4, order_id: 9003, opened_by: 1,
        opener: null, opened_at: new Date(), paid_at: null,
        closed_at: null, guest_count: null,
        order: { ...order, state: 'draft', grand_total: 0, payments: [] },
      }]);

      const map = await service.floorMap();

      expect(map[0].active_session?.customer_label).toBe(expected);
      expect(prismaMock.table_sessions.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            order: {
              select: expect.objectContaining({
                customer_alias: true,
                users: { select: { first_name: true, last_name: true } },
              }),
            },
          }),
        }),
      );
      expect(prismaMock.table_sessions.findMany).toHaveBeenCalledTimes(1);
    });

    // QUI-1326 — resumen de la cuenta para las tarjetas de «Ocupadas».
    describe('account summary', () => {
      const line = (patch: Record<string, unknown> = {}) => ({
        session_id: 52,
        quantity: 1,
        item_type: 'physical',
        skip_kds: false,
        fulfillment_destination: null,
        delivered: false,
        kitchen_status: null,
        ...patch,
      });
      const summaryOf = async (
        order: Record<string, unknown>,
        lines: Array<Record<string, unknown>> = [],
      ) => {
        prismaMock.$queryRaw.mockResolvedValueOnce(lines);
        prismaMock.tables.findMany.mockResolvedValueOnce([{ id: 4, store_id: STORE_ID, name: 'Mesa 4', status: 'occupied' }]);
        prismaMock.table_sessions.findMany.mockResolvedValueOnce([{
          id: 52, table_id: 4, order_id: 9003, opened_by: 1, opener: null,
          opened_at: new Date(), paid_at: null, closed_at: null, guest_count: null,
          order: {
            customer_alias: null, users: null, state: 'draft', grand_total: '50000',
            remaining_balance: '0', payment_form: null, payments: [],
            ...order,
          },
        }]);
        const [table] = await service.floorMap();
        return table.active_session!.account!;
      };

      it('counts units by phase, with the latest kitchen row winning', async () => {
        const account = await summaryOf({}, [
            line({ quantity: 2, item_type: 'prepared' }),
            line({ quantity: 3, item_type: 'prepared', kitchen_status: 'in_preparation' }),
            line({ item_type: 'prepared', kitchen_status: 'ready' }),
            line({ quantity: 4 }),
            line({ item_type: 'prepared', skip_kds: true }),
            line({ delivered: true }),
            // De otra cuenta: no se mezcla.
            line({ session_id: 53, quantity: 9 }),
        ]);
        expect(account).toMatchObject({
          item_count: 12, to_fire_count: 2, in_kitchen_count: 3, to_deliver_count: 6,
        });
        // SQL directo: siempre lleva la tienda y deja fuera las canceladas.
        const query = prismaMock.$queryRaw.mock.calls.at(-1)[0];
        expect(query.values).toEqual([STORE_ID]);
        expect(query.sql).toContain('ts.store_id = ');
        expect(query.sql).toContain('oi.cancelled_at IS NULL');
      });

      it.each([
        ['nothing paid', { payments: [] }, 50000, 'unpaid'],
        ['a pending payment', { payments: [{ state: 'pending', amount: 50000, withheld_amount: 0 }] }, 50000, 'unpaid'],
        ['a partial payment', { remaining_balance: '30000', payments: [{ state: 'succeeded', amount: 20000, withheld_amount: 0 }] }, 30000, 'partial'],
        ['the full payment', { payments: [{ state: 'succeeded', amount: 50000, withheld_amount: 0 }] }, 0, 'paid'],
        ['a credit sale', { payment_form: '2', remaining_balance: '50000' }, 0, 'credit'],
      ])('reports the balance with %s', async (_case, order, balance_due, payment_state) => {
        const account = await summaryOf(order);
        expect(account.money).toEqual({ grand_total: 50000, balance_due, payment_state });
      });

      it('never sends money to the kitchen role (ADR-10)', async () => {
        context.roles = ['kitchen'];
        const account = await summaryOf({}, [line()]);
        expect(account.money).toBeNull();
        expect(account.item_count).toBe(1);
      });
    });

    it('QUI-1396: con ids lee solo esas mesas, sus cuentas y sus reservas', async () => {
      prismaMock.tables.findMany.mockResolvedValueOnce([{ id: 4, store_id: STORE_ID, name: 'Mesa 4', status: 'available' }]);
      prismaMock.table_sessions.findMany.mockResolvedValueOnce([]);
      const map = await service.floorMap([4, 9]);
      expect(map.map((t) => t.id)).toEqual([4]);
      const only = { in: [4, 9] };
      expect(prismaMock.tables.findMany.mock.calls[0][0].where).toEqual({ id: only });
      expect(prismaMock.table_sessions.findMany.mock.calls[0][0].where).toEqual({ table_id: only, closed_at: null });
      expect(prismaMock.bookings.findMany.mock.calls[0][0].where.table_id).toEqual(only);
      expect(prismaMock.$queryRaw.mock.calls[0][0].values).toEqual([STORE_ID, [4, 9]]);
    });

    it('leaves the waiter empty for anonymous QR sessions without another query', async () => {
      prismaMock.tables.findMany.mockResolvedValueOnce([{
        id: 3, store_id: STORE_ID, name: 'Mesa 3', zone: null,
        capacity: 2, status: 'occupied', pos_x: null, pos_y: null,
        created_at: null, updated_at: null,
      }]);
      prismaMock.table_sessions.findMany.mockResolvedValueOnce([{
        id: 51, table_id: 3, order_id: 9002, opened_by: null,
        opener: null, opened_at: new Date(), paid_at: null,
        closed_at: null, guest_count: 2,
      }]);

      const map = await service.floorMap();

      expect(map[0].active_session?.waiter).toBeNull();
      expect(map[0].active_session?.opened_by).toBeNull();
      expect(prismaMock.table_sessions.findMany).toHaveBeenCalledTimes(1);
    });
  });

  describe('meseros asignados en las lecturas', () => {
    const row = {
      id: 7,
      store_id: STORE_ID,
      name: 'Mesa 7',
      status: 'available',
      table_waiters: [{ user_id: 21 }, { user_id: 34 }],
    };

    it('findAll devuelve waiter_user_ids de cada mesa', async () => {
      prismaMock.tables.findMany.mockResolvedValue([row]);
      const { data } = await service.findAll({} as any);
      expect(prismaMock.tables.findMany.mock.calls.at(-1)[0].include).toHaveProperty(
        'table_waiters',
      );
      expect(data[0].waiter_user_ids).toEqual([21, 34]);
      expect(data[0]).not.toHaveProperty('table_waiters');
    });

    it('findOne devuelve waiter_user_ids', async () => {
      prismaMock.tables.findFirst.mockResolvedValue(row);
      prismaMock.table_sessions.findFirst.mockResolvedValueOnce(null);
      const table = await service.findOne(7);
      expect(table.waiter_user_ids).toEqual([21, 34]);
    });

    it('floorMap devuelve waiter_user_ids de cada mesa', async () => {
      prismaMock.tables.findMany.mockResolvedValueOnce([row]);
      prismaMock.table_sessions.findMany.mockResolvedValueOnce([]);
      const [table] = await service.floorMap();
      expect(prismaMock.tables.findMany.mock.calls[0][0].include).toHaveProperty(
        'table_waiters',
      );
      expect(table.waiter_user_ids).toEqual([21, 34]);
      expect(table).not.toHaveProperty('table_waiters');
    });
  });

  describe('remove', () => {
    it('rejects when sessions exist (audit trail protection)', async () => {
      prismaMock.tables.findFirst.mockResolvedValueOnce({ id: 1 });
      prismaMock.table_sessions.count.mockResolvedValueOnce(2);
      await expect(service.remove(1)).rejects.toBeInstanceOf(
        VendixHttpException,
      );
      expect(prismaMock.tables.delete).not.toHaveBeenCalled();
    });
  });

  // QUI-1387 — «Alinear mesas» guarda todas las posiciones o ninguna.
  describe('updatePositions', () => {
    const positions = [
      { id: 7, pos_x: 174, pos_y: 0 },
      { id: 3, pos_x: 0, pos_y: 0 },
    ];

    beforeEach(() => {
      prismaMock.tables.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    });

    it('saves every position in one transaction, only for this store', async () => {
      prismaMock.tables.count.mockResolvedValueOnce(2);
      await expect(service.updatePositions({ positions })).resolves.toEqual({
        count: 2,
      });
      expect(prismaMock.tables.count).toHaveBeenCalledWith({
        where: { id: { in: [3, 7] }, store_id: STORE_ID },
      });
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(
        prismaMock.tables.updateMany.mock.calls.map(([args]: any) => args),
      ).toEqual([
        {
          where: { id: 3, store_id: STORE_ID },
          data: { pos_x: 0, pos_y: 0, updated_at: expect.any(Date) },
        },
        {
          where: { id: 7, store_id: STORE_ID },
          data: { pos_x: 174, pos_y: 0, updated_at: expect.any(Date) },
        },
      ]);
    });

    it('writes nothing when a table belongs to another store', async () => {
      prismaMock.tables.count.mockResolvedValueOnce(1);
      await expect(
        service.updatePositions({ positions }),
      ).rejects.toBeInstanceOf(VendixHttpException);
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(prismaMock.tables.updateMany).not.toHaveBeenCalled();
    });

    it('aborts the transaction when a table disappears while saving', async () => {
      prismaMock.tables.count.mockResolvedValueOnce(2);
      prismaMock.tables.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
      await expect(
        service.updatePositions({ positions }),
      ).rejects.toBeInstanceOf(VendixHttpException);
    });
  });

  // QUI-1313 — «No permitir cerrar mesa sin pago» también protege «Liberar».
  describe('update — liberar mesa con el flag «No permitir cerrar mesa sin pago»', () => {
    let settingsMock: { getSettings: jest.Mock };
    let guarded: TablesService;

    const unpaidOrder = {
      state: 'created',
      grand_total: 12500.5,
      remaining_balance: null,
      payment_form: '1',
      payments: [],
    };
    const lastSession = { order_id: 30, paid_at: null };

    beforeEach(() => {
      prismaMock.orders = { findFirst: jest.fn() };
      settingsMock = {
        getSettings: jest.fn().mockResolvedValue({
          restaurant: { block_close_without_payment: true },
        }),
      };
      guarded = new TablesService(
        prismaMock as any,
        { generateDataUrl: jest.fn() } as any,
        { push: jest.fn() } as any,
        undefined,
        settingsMock as any,
      );
      prismaMock.tables.update.mockResolvedValue({
        id: 1,
        name: 'Mesa 1',
        status: 'available',
      });
    });

    const tableIn = (status: string) =>
      prismaMock.tables.findFirst.mockResolvedValueOnce({
        id: 1,
        name: 'Mesa 1',
        status,
      });

    it('con saldo por cobrar NO libera la mesa y dice cuánto falta', async () => {
      tableIn('cleaning');
      prismaMock.table_sessions.findFirst
        .mockResolvedValueOnce(null) // sin cuenta abierta
        .mockResolvedValueOnce(lastSession) // última cuenta de la mesa
        .mockResolvedValueOnce(null); // la orden no sigue en otra mesa
      prismaMock.orders.findFirst.mockResolvedValueOnce(unpaidOrder);

      const err = await guarded
        .update(1, { status: 'available' } as any)
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(VendixHttpException);
      const response = (err as VendixHttpException).getResponse() as {
        error_code: string;
        message: string;
      };
      expect(response.error_code).toBe('TABLE_SESSION_UNPAID_BALANCE');
      expect(response.message).toContain('$12.500,50 por cobrar');
      expect(prismaMock.tables.update).not.toHaveBeenCalled();
    });

    it('con la cuenta pagada libera como hoy', async () => {
      tableIn('cleaning');
      prismaMock.table_sessions.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ order_id: 30, paid_at: new Date() });

      await guarded.update(1, { status: 'available' } as any);

      expect(prismaMock.orders.findFirst).not.toHaveBeenCalled();
      expect(prismaMock.tables.update).toHaveBeenCalledTimes(1);
    });

    it('si la orden sigue abierta en otra mesa (traslado), esta mesa se libera', async () => {
      tableIn('cleaning');
      prismaMock.table_sessions.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(lastSession)
        .mockResolvedValueOnce({ id: 88 });

      await guarded.update(1, { status: 'available' } as any);

      expect(prismaMock.orders.findFirst).not.toHaveBeenCalled();
      expect(prismaMock.tables.update).toHaveBeenCalledTimes(1);
    });

    it('una mesa que ya está libre pasa a reservada sin revisar cuentas viejas', async () => {
      tableIn('available');
      prismaMock.table_sessions.findFirst.mockResolvedValueOnce(null);

      await guarded.update(1, { status: 'reserved' } as any);

      expect(settingsMock.getSettings).not.toHaveBeenCalled();
      expect(prismaMock.tables.update).toHaveBeenCalledTimes(1);
    });

    it('con el flag apagado libera aunque haya saldo', async () => {
      settingsMock.getSettings.mockResolvedValue({
        restaurant: { block_close_without_payment: false },
      });
      tableIn('cleaning');
      prismaMock.table_sessions.findFirst.mockResolvedValueOnce(null);

      await guarded.update(1, { status: 'available' } as any);

      expect(prismaMock.orders.findFirst).not.toHaveBeenCalled();
      expect(prismaMock.tables.update).toHaveBeenCalledTimes(1);
    });
  });

  // QUI-899 — creación masiva con la misma configuración y numeración continua.
  describe('bulkCreate', () => {
    let nextId: number;

    const existingNames = (names: string[]) =>
      prismaMock.tables.findMany.mockResolvedValueOnce(
        names.map((name) => ({ name })),
      );
    const createdNames = (): string[] =>
      prismaMock.tables.create.mock.calls.map(
        (call: any[]) => call[0].data.name,
      );

    beforeEach(() => {
      nextId = 500;
      prismaMock.tables.create.mockImplementation(({ data }: any) =>
        Promise.resolve({ id: nextId++, ...data }),
      );
      prismaMock.table_waiters = {
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      };
      prismaMock.store_users = {
        findMany: jest.fn().mockResolvedValue([]),
      };
      prismaMock.user_roles = {
        findMany: jest.fn().mockResolvedValue([]),
      };
    });

    it('first batch of 4 in an empty store creates Mesa 1 to Mesa 4', async () => {
      existingNames([]);

      const result = await service.bulkCreate({ quantity: 4 } as any);

      expect(createdNames()).toEqual(['Mesa 1', 'Mesa 2', 'Mesa 3', 'Mesa 4']);
      expect(result.count).toBe(4);
      expect(result.first_name).toBe('Mesa 1');
      expect(result.last_name).toBe('Mesa 4');
      expect(result.tables.map((t: any) => t.id)).toEqual([500, 501, 502, 503]);
    });

    it('with Mesa 1 to Mesa 4 already created, a batch of 6 continues at Mesa 5 to Mesa 10', async () => {
      existingNames(['Mesa 1', 'Mesa 2', 'Mesa 3', 'Mesa 4']);

      const result = await service.bulkCreate({
        quantity: 6,
        name_prefix: 'Mesa',
      } as any);

      expect(createdNames()).toEqual([
        'Mesa 5',
        'Mesa 6',
        'Mesa 7',
        'Mesa 8',
        'Mesa 9',
        'Mesa 10',
      ]);
      expect(result.first_name).toBe('Mesa 5');
      expect(result.last_name).toBe('Mesa 10');
    });

    it('continues from the highest existing number (gaps, case and spacing) and never reuses a name', async () => {
      existingNames([
        'Mesa 1',
        'mesa 7',
        'Mesa  3',
        'Mesa VIP',
        'Mesa 2B',
        'Mesas 40',
      ]);

      await service.bulkCreate({ quantity: 2, name_prefix: 'Mesa' } as any);

      expect(createdNames()).toEqual(['Mesa 8', 'Mesa 9']);
      // Lookup is scoped to the store (a transaction is not) and narrowed by prefix.
      expect(prismaMock.tables.findMany).toHaveBeenCalledWith({
        where: {
          store_id: STORE_ID,
          name: { startsWith: 'Mesa', mode: 'insensitive' },
        },
        select: { name: true },
      });
    });

    it('uses the typed name as the base, dropping a trailing number ("Barra 1" → Barra 1, Barra 2)', async () => {
      existingNames([]);

      await service.bulkCreate({ quantity: 2, name_prefix: '  Barra   1 ' } as any);

      expect(createdNames()).toEqual(['Barra 1', 'Barra 2']);
    });

    it('applies the same zone, capacity, status and waiters to every table', async () => {
      existingNames([]);
      prismaMock.store_users.findMany.mockResolvedValueOnce([
        { user_id: 7 },
        { user_id: 8 },
      ]);

      await service.bulkCreate({
        quantity: 3,
        name_prefix: 'Mesa',
        zone: 'Terraza',
        capacity: 4,
        status: 'reserved',
        waiter_user_ids: [7, 8],
      } as any);

      expect(prismaMock.tables.create).toHaveBeenCalledTimes(3);
      for (const call of prismaMock.tables.create.mock.calls) {
        expect(call[0].data).toEqual(
          expect.objectContaining({
            store_id: STORE_ID,
            zone: 'Terraza',
            capacity: 4,
            status: 'reserved',
            public_token: expect.any(String),
          }),
        );
      }
      const tokens = prismaMock.tables.create.mock.calls.map(
        (call: any[]) => call[0].data.public_token,
      );
      expect(new Set(tokens).size).toBe(3);
      // Staff guard runs once for the whole batch, not per table.
      expect(prismaMock.store_users.findMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.table_waiters.createMany).toHaveBeenCalledWith({
        data: [
          { table_id: 500, user_id: 7 },
          { table_id: 500, user_id: 8 },
          { table_id: 501, user_id: 7 },
          { table_id: 501, user_id: 8 },
          { table_id: 502, user_id: 7 },
          { table_id: 502, user_id: 8 },
        ],
        skipDuplicates: true,
      });
      // Everything happens inside one transaction (all or nothing).
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    });

    it('rejects non-staff waiters before creating anything', async () => {
      prismaMock.store_users.findMany.mockResolvedValueOnce([]);

      await expect(
        service.bulkCreate({ quantity: 3, waiter_user_ids: [99] } as any),
      ).rejects.toThrow('Uno o más usuarios no son staff de la tienda');
      expect(prismaMock.tables.create).not.toHaveBeenCalled();
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it('lays the batch out on a 5-column grid from the given origin so tables never stack', async () => {
      existingNames([]);
      prismaMock.tables.findMany.mockResolvedValueOnce([]); // placed tables

      await service.bulkCreate({ quantity: 7, pos_x: 10, pos_y: 20 } as any);

      const positions = prismaMock.tables.create.mock.calls.map(
        (call: any[]) => [call[0].data.pos_x, call[0].data.pos_y],
      );
      expect(positions).toEqual([
        [10, 20],
        [184, 20],
        [358, 20],
        [532, 20],
        [706, 20],
        [10, 160],
        [184, 160],
      ]);
    });

    // QUI-1386 — el segundo grupo con posición caía encima del primero.
    it('skips the grid slots that would touch a table already placed', async () => {
      existingNames(['Mesa 1', 'Mesa 2']);
      prismaMock.tables.findMany.mockResolvedValueOnce([
        { pos_x: 0, pos_y: 0 },
        { pos_x: 400, pos_y: 30 },
      ]);

      await service.bulkCreate({ quantity: 3, pos_x: 0, pos_y: 0 } as any);

      expect(
        prismaMock.tables.create.mock.calls.map((call: any[]) => [
          call[0].data.name,
          call[0].data.pos_x,
          call[0].data.pos_y,
        ]),
      ).toEqual([
        ['Mesa 3', 174, 0],
        ['Mesa 4', 696, 0],
        ['Mesa 5', 0, 140],
      ]);
      expect(prismaMock.tables.findMany.mock.calls[1][0].where.store_id).toBe(STORE_ID);
    });

    it('counts names without a space ("Mesa7") so the batch does not repeat a number', async () => {
      existingNames(['Mesa 2', 'Mesa7']);
      await service.bulkCreate({ quantity: 1 } as any);
      expect(createdNames()).toEqual(['Mesa 8']);
    });

    it('takes the store lock before reading the names', async () => {
      existingNames([]);
      await service.bulkCreate({ quantity: 1 } as any);
      expect(prismaMock.$executeRaw.mock.calls[0][0].join('?')).toContain('pg_advisory_xact_lock');
      expect(prismaMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prismaMock.tables.findMany.mock.invocationCallOrder[0],
      );
    });

    it('creates nothing when the names shown in the preview changed', async () => {
      existingNames(['Mesa 60']);
      await expect(
        service.bulkCreate({ quantity: 10, expected_first_name: 'Mesa 51' } as any),
      ).rejects.toMatchObject({ errorCode: 'TABLES_CHANGED_001' });
      expect(prismaMock.tables.create).not.toHaveBeenCalled();
    });

    it('the preview says the first and last name and where it continues', async () => {
      existingNames(['Mesa 50', 'mesa 7']);
      await expect(service.previewBulk({ quantity: 10 } as any)).resolves.toEqual({
        first_name: 'Mesa 51',
        last_name: 'Mesa 60',
        continues_after: 'Mesa 50',
      });
      existingNames([]);
      await expect(
        service.previewBulk({ quantity: 2, name_prefix: 'Barra' } as any),
      ).resolves.toEqual({ first_name: 'Barra 1', last_name: 'Barra 2', continues_after: null });
      expect(prismaMock.tables.create).not.toHaveBeenCalled();
    });

    it('without an origin leaves positions empty so the floor map auto-places them', async () => {
      existingNames([]);

      await service.bulkCreate({ quantity: 2 } as any);

      for (const call of prismaMock.tables.create.mock.calls) {
        expect(call[0].data.pos_x).toBeNull();
        expect(call[0].data.pos_y).toBeNull();
      }
    });

    it('pushes a single table_created event for the whole batch', async () => {
      existingNames([]);
      const sse = { push: jest.fn() };
      service = new TablesService(prismaMock as any, {} as any, sse as any);

      await service.bulkCreate({ quantity: 3 } as any);

      expect(sse.push).toHaveBeenCalledTimes(1);
      expect(sse.push).toHaveBeenCalledWith(
        STORE_ID,
        expect.objectContaining({
          type: 'table_created',
          data: expect.objectContaining({
            table_ids: [500, 501, 502],
            count: 3,
          }),
        }),
      );
    });

    it('a concurrent batch that grabbed the same names fails whole with TABLE_DUP_NAME', async () => {
      existingNames([]);
      prismaMock.$transaction.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );

      await expect(
        service.bulkCreate({ quantity: 2 } as any),
      ).rejects.toMatchObject({ errorCode: 'TABLE_DUP_NAME' });
    });

    it('rejects a batch whose generated names would exceed 100 characters', async () => {
      const prefix = 'M'.repeat(90);
      existingNames([`${prefix} 999999999`]);

      await expect(
        service.bulkCreate({ quantity: 1, name_prefix: prefix } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prismaMock.tables.create).not.toHaveBeenCalled();
    });
  });

  // QUI-1386 — un solo orden, el del servidor, en listas, plano y selectores.
  describe('orden de las mesas', () => {
    const row = (id: number, name: string, patch: Record<string, unknown> = {}) => ({
      id, store_id: STORE_ID, name, zone: null, status: 'available', sort_order: null, table_waiters: [], ...patch,
    });
    /** Una base mínima: las mesas salen como texto, que es lo que hacía Postgres. */
    const db = (rows: any[]) =>
      prismaMock.tables.findMany.mockImplementation(async ({ where }: any = {}) =>
        [...rows]
          .sort((a, b) => (a.name < b.name ? -1 : 1))
          .filter(
            (t) =>
              (!where?.id || where.id.in.includes(t.id)) &&
              (!where?.status || t.status === where.status) &&
              (!where?.zone || t.zone === where.zone),
          ),
      );
    const fifty = () => Array.from({ length: 50 }, (_, i) => row(i + 1, `Mesa ${i + 1}`));
    const ids = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => from + i);

    it('la lista sale de Mesa 1 a Mesa 50, también al cambiar de página', async () => {
      db(fifty());
      const pages: Awaited<ReturnType<TablesService['findAll']>>[] = [];
      for (const page of [1, 2, 3]) {
        pages.push(await service.findAll({ page, limit: 20 } as any));
      }
      expect(pages.map((p) => p.data.map((t: any) => t.id))).toEqual([
        ids(1, 20), ids(21, 40), ids(41, 50),
      ]);
      expect(pages[2].meta).toEqual({ total: 50, page: 3, limit: 20, totalPages: 3 });
    });

    it('un filtro no cambia el orden ni el total', async () => {
      const rows = fifty();
      rows[1].status = rows[9].status = rows[2].status = 'reserved';
      db(rows);
      const result = await service.findAll({ status: 'reserved' } as any);
      expect(result.data.map((t: any) => t.name)).toEqual(['Mesa 2', 'Mesa 3', 'Mesa 10']);
      expect(result.meta.total).toBe(3);
    });

    it('el plano y la lista usan el mismo orden, con el guardado incluido', async () => {
      db([
        row(1, 'Mesa 1', { sort_order: 2 }),
        row(2, 'Mesa 2', { sort_order: 1 }),
        row(3, 'Mesa 10'),
        row(4, 'Mesa 3'),
        row(5, 'Barra 1', { zone: 'Barra' }),
      ]);
      prismaMock.table_sessions.findMany.mockResolvedValue([]);
      const expected = [5, 2, 1, 4, 3];
      expect((await service.floorMap()).map((t) => t.id)).toEqual(expected);
      expect((await service.findAll({} as any)).data.map((t: any) => t.id)).toEqual(expected);
    });

    describe('reordenar', () => {
      const saved = () => prismaMock.$executeRaw.mock.calls.slice(1);

      it('guarda solo la zona pedida, y solo el orden', async () => {
        db([row(1, 'Mesa 1'), row(2, 'Mesa 2'), row(9, 'Mesa 9', { zone: 'Terraza' })]);
        await service.reorder({ table_ids: [2, 9, 1, 777] } as any);
        // 9 es de otra zona y 777 no existe en la tienda: se ignoran.
        expect(prismaMock.tables.updateMany).toHaveBeenCalledWith({
          where: { store_id: STORE_ID, id: { in: [1, 2] } },
          data: { sort_order: null },
        });
        expect(saved()).toHaveLength(1);
        expect(saved()[0].slice(1)).toEqual([[2, 1], STORE_ID]);
        expect(prismaMock.tables.update).not.toHaveBeenCalled();
      });

      it('el orden de número no se guarda: sigue mandando el número', async () => {
        db([row(1, 'Mesa 1'), row(2, 'Mesa 2'), row(3, 'Mesa 10')]);
        await service.reorder({ zone: '', table_ids: [1, 2, 3] } as any);
        expect(prismaMock.tables.updateMany).toHaveBeenCalledTimes(1);
        expect(saved()).toHaveLength(0);
      });

      it('sin ninguna mesa de esa zona avisa que cambiaron y no escribe', async () => {
        db([row(1, 'Mesa 1')]);
        await expect(
          service.reorder({ zone: 'Terraza', table_ids: [1] } as any),
        ).rejects.toMatchObject({ errorCode: 'TABLES_CHANGED_001' });
        expect(prismaMock.tables.updateMany).not.toHaveBeenCalled();
      });

      it('entrega cada zona con su orden actual y el de número', async () => {
        db([row(1, 'Mesa 1', { sort_order: 2 }), row(2, 'Mesa 2', { sort_order: 1 })]);
        await expect(service.getOrder()).resolves.toEqual([
          { zone: null, tables: [{ id: 2, name: 'Mesa 2' }, { id: 1, name: 'Mesa 1' }], by_number: [1, 2] },
        ]);
      });
    });

    it.each([
      ['otra zona', { zone: 'Terraza' }, true],
      ['la misma zona', { zone: 'Salón ' }, false],
      ['solo el nombre', { name: 'Mesa 20' }, false],
    ])('editar %s: ¿suelta el lugar guardado?', async (_case, dto, released) => {
      prismaMock.tables.findFirst
        .mockResolvedValueOnce(row(1, 'Mesa 1', { zone: 'Salón', sort_order: 4 }))
        .mockResolvedValue(null);
      prismaMock.tables.update.mockResolvedValue(row(1, 'Mesa 1'));
      await service.update(1, dto as any);
      const { data } = prismaMock.tables.update.mock.calls[0][0];
      expect('sort_order' in data).toBe(released);
    });
  });
});

describe('TablesService.getExistingQr (consulta de Vex)', () => {
  const build = (public_token: string | null) => {
    const service = Object.create(TablesService.prototype);
    service.getById = jest.fn().mockResolvedValue({ id: 5, public_token });
    service.getQr = jest.fn().mockResolvedValue({ public_url: 'https://x' });
    return service;
  };

  it('una mesa sin QR responde null y no genera el token', async () => {
    const service = build(null);
    await expect(service.getExistingQr(5)).resolves.toBeNull();
    expect(service.getQr).not.toHaveBeenCalled();
  });

  it('una mesa con QR lo devuelve igual que la pantalla', async () => {
    await expect(build('tok').getExistingQr(5)).resolves.toEqual({
      public_url: 'https://x',
    });
  });
});
