import { SessionsService, humanCashReference } from './sessions.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { MovementsService } from '../movements/movements.service';
import { AIEngineService } from '../../../../ai-engine/ai-engine.service';
import { SettingsService } from '../../settings/settings.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import { createHash } from 'node:crypto';
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({ recordTriggerEvent: jest.fn().mockResolvedValue(false) }));

/**
 * QUI-572 — regresión del cierre de caja contra un esperado rancio.
 *
 * El bug original: el modal de cierre fotografiaba el "efectivo esperado" una
 * sola vez al abrirse y nunca lo refrescaba. Si entraba una venta mientras el
 * operario contaba, el arqueo se hacía contra la cifra vieja mientras el backend
 * calculaba `difference` contra datos frescos — y registraba un faltante que no
 * existía, en silencio.
 *
 * El candado es `expected_closing_amount_seen`: el cliente declara qué cifra
 * tenía en pantalla y el backend rechaza el cierre si ya no coincide. El campo
 * es OPCIONAL a propósito (`apps/mobile` no lo manda), así que el caso "ausente"
 * se prueba explícitamente: si se rompe, rompemos el móvil.
 *
 * Quitar el candado de `closeSession` debe romper exactamente el primer caso.
 */

const STORE_ID = 10;
const ORGANIZATION_ID = 6;
const USER_ID = 15;
const SESSION_ID = 77;

/** Escenario del reporte: apertura de $100.000 y un `cash_in` de $27.000. */
const OPENING_AMOUNT = 100000;
const CASH_IN_AMOUNT = 27000;
const EXPECTED_FRESH = OPENING_AMOUNT + CASH_IN_AMOUNT; // 127.000

const OPEN_SESSION = {
  id: SESSION_ID,
  store_id: STORE_ID,
  status: 'open',
  opening_amount: OPENING_AMOUNT,
  pending_orders_tracking_enabled: true,
};

const REPRO_MOVEMENTS = [
  { type: 'opening_balance', amount: OPENING_AMOUNT, payment_method: 'cash' },
  { type: 'cash_in', amount: CASH_IN_AMOUNT, payment_method: 'cash' },
];

describe('SessionsService — cierre de caja y resumen autoritativo (QUI-572)', () => {
  let service: SessionsService;
  let prismaMock: any;
  let event_emitter: { emit: jest.Mock };

  /**
   * `cash_register_sessions.findFirst` se llama dos veces en `closeSession`:
   * la primera para validar la sesión abierta y la segunda DENTRO de la
   * transacción para devolver la sesión ya cerrada. Este helper encadena ambas.
   */
  const stubCloseFlow = (
    closed: Record<string, unknown>,
    open: Record<string, unknown> = OPEN_SESSION,
  ) => {
    prismaMock.cash_register_sessions.findFirst
      .mockResolvedValueOnce(open)
      .mockResolvedValueOnce({ ...open, status: 'closed', ...closed });
  };

  beforeEach(() => {
    jest.clearAllMocks();

    prismaMock = {
      cash_register_sessions: {
        findFirst: jest.fn(),
        create: jest.fn().mockResolvedValue({ id: SESSION_ID, store_id: STORE_ID, opened_by: USER_ID }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      cash_registers: { findFirst: jest.fn() },
      cash_register_movements: {
        findMany: jest.fn().mockResolvedValue(REPRO_MOVEMENTS),
        create: jest.fn().mockResolvedValue({}),
      },
      users: {
        findMany: jest.fn(async ({ where }: any) =>
          [
            { id: USER_ID, first_name: 'Luz', last_name: 'Gil' },
            { id: 9, first_name: 'Ana', last_name: 'Paz' },
          ].filter((u) => where.id.in.includes(u.id)),
        ),
      },
      stores: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ organization_id: ORGANIZATION_ID }),
      },
      orders: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      accounting_entry_failures: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      store_settings: { findUnique: jest.fn().mockResolvedValue(null) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: SESSION_ID }]),
      $transaction: jest.fn((cb: any) => cb(prismaMock)),
    };

    event_emitter = { emit: jest.fn() };

    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: STORE_ID,
      organization_id: ORGANIZATION_ID,
      user_id: USER_ID,
      is_super_admin: false,
    } as any);

    const settingsServiceMock = {
      getStoreCurrency: jest.fn().mockResolvedValue('COP'),
      getSettings: jest.fn().mockResolvedValue({
        pos: { cash_register: { enabled: false } },
      }),
    };

    service = new SessionsService(
      prismaMock as unknown as StorePrismaService,
      {} as unknown as MovementsService,
      event_emitter as any,
      {} as unknown as AIEngineService,
      settingsServiceMock as unknown as SettingsService,
    );
  });

  it('Flujos P1.1: openSession registra cash_session.opened con la transacción de la apertura', async () => {
    (recordTriggerEvent as jest.Mock).mockClear();
    prismaMock.cash_registers.findFirst.mockResolvedValue({ id: 3, is_active: true });
    prismaMock.cash_register_sessions.findFirst.mockResolvedValue(null);
    prismaMock.cash_register_sessions.create.mockResolvedValue({
      id: SESSION_ID,
      store_id: STORE_ID,
      opened_by: USER_ID,
      cash_register_id: 3,
      opening_amount: 50000,
    });

    await service.openSession({ cash_register_id: 3, opening_amount: 50000 } as any);

    expect(recordTriggerEvent).toHaveBeenCalledWith(
      prismaMock,
      'cash_session.opened',
      {
        store_id: STORE_ID,
        session_id: SESSION_ID,
        register_id: 3,
        user_id: USER_ID,
        opening_amount: 50000,
      },
    );
  });

  it('Flujos P1.1: closeSession registra cash_session.closed con la transacción del cierre y no emite si falla', async () => {
    (recordTriggerEvent as jest.Mock).mockClear();
    stubCloseFlow({
      cash_register_id: 3,
      closed_by: USER_ID,
      actual_closing_amount: EXPECTED_FRESH,
      difference: 0,
    });

    await service.closeSession(SESSION_ID, {
      actual_closing_amount: EXPECTED_FRESH,
      expected_closing_amount_seen: EXPECTED_FRESH,
    } as any);

    expect(recordTriggerEvent).toHaveBeenCalledWith(
      prismaMock,
      'cash_session.closed',
      {
        store_id: STORE_ID,
        session_id: SESSION_ID,
        register_id: 3,
        user_id: USER_ID,
        closing_amount: EXPECTED_FRESH,
        difference: 0,
      },
    );

    event_emitter.emit.mockClear();
    stubCloseFlow({ cash_register_id: 3, closed_by: USER_ID });
    (recordTriggerEvent as jest.Mock).mockRejectedValueOnce(new Error('outbox down'));
    await expect(
      service.closeSession(SESSION_ID, {
        actual_closing_amount: EXPECTED_FRESH,
        expected_closing_amount_seen: EXPECTED_FRESH,
      } as any),
    ).rejects.toThrow('outbox down');
    expect(event_emitter.emit).not.toHaveBeenCalled();
  });

  it('habilita atribución de pendientes en sesiones recién abiertas', async () => {
    prismaMock.cash_registers.findFirst.mockResolvedValue({ id: 3, is_active: true });
    prismaMock.cash_register_sessions.findFirst.mockResolvedValue(null);
    prismaMock.cash_register_sessions.create.mockResolvedValue({
      id: SESSION_ID,
      store_id: STORE_ID,
      opened_by: USER_ID,
    });

    await service.openSession({ cash_register_id: 3, opening_amount: 0 } as any);

    expect(prismaMock.cash_register_sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ pending_orders_tracking_enabled: true }),
      }),
    );
  });

  describe('openSession / getActiveSession — una sesión por usuario (B14)', () => {
    const p2002 = (target: string) =>
      Object.assign(new Error('Unique constraint failed'), {
        code: 'P2002',
        meta: { target },
      });

    beforeEach(() => {
      prismaMock.cash_registers.findFirst.mockResolvedValue({ id: 3, is_active: true });
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(null);
    });

    it('valida la sesión del usuario DENTRO de la transacción (open o suspended)', async () => {
      const order: string[] = [];
      prismaMock.$transaction.mockImplementation((cb: any) => {
        order.push('tx:start');
        return cb(prismaMock).finally(() => order.push('tx:end'));
      });
      prismaMock.cash_register_sessions.findFirst.mockImplementation(async () => {
        order.push('findFirst');
        return null;
      });

      await service.openSession({ cash_register_id: 3, opening_amount: 0 } as any);

      expect(order[0]).toBe('tx:start');
      expect(order.filter((e) => e === 'findFirst')).toHaveLength(2);
      expect(prismaMock.cash_register_sessions.findFirst).toHaveBeenCalledWith({
        where: { opened_by: USER_ID, status: { in: ['open', 'suspended'] } },
      });
    });

    it('rechaza con el mensaje "ya abierta" cuando ya tiene una sesión', async () => {
      prismaMock.cash_register_sessions.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 99 });
      await expect(
        service.openSession({ cash_register_id: 3, opening_amount: 0 } as any),
      ).rejects.toThrow('Ya tienes una sesión abierta en otra caja');
      expect(prismaMock.cash_register_sessions.create).not.toHaveBeenCalled();
    });

    it('apertura concurrente: P2002 del índice por usuario se traduce al mismo error', async () => {
      prismaMock.cash_register_sessions.create.mockRejectedValueOnce(
        p2002('cash_register_sessions_one_open_per_user'),
      );
      await expect(
        service.openSession({ cash_register_id: 3, opening_amount: 0 } as any),
      ).rejects.toThrow('Ya tienes una sesión abierta en otra caja');
    });

    it('apertura concurrente: P2002 del índice por caja se traduce al error de caja', async () => {
      prismaMock.cash_register_sessions.create.mockRejectedValueOnce(
        p2002('cash_register_sessions_one_open_per_register'),
      );
      await expect(
        service.openSession({ cash_register_id: 3, opening_amount: 0 } as any),
      ).rejects.toThrow('Esta caja ya tiene una sesión abierta');
    });

    it('QUI-1509: si la desactivaron justo antes, no abre el turno', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([]);
      await expect(
        service.openSession({ cash_register_id: 3, opening_amount: 0 } as any),
      ).rejects.toThrow('no encontrada o inactiva');
      expect(prismaMock.cash_register_sessions.create).not.toHaveBeenCalled();
    });

    it('un error distinto de P2002 se propaga sin traducir', async () => {
      prismaMock.cash_register_sessions.create.mockRejectedValueOnce(new Error('boom'));
      await expect(
        service.openSession({ cash_register_id: 3, opening_amount: 0 } as any),
      ).rejects.toThrow('boom');
    });

    it('getActiveSession ordena por opened_at desc, id desc', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({ id: 1 });
      await service.getActiveSession(USER_ID);
      expect(prismaMock.cash_register_sessions.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: 'open', opened_by: USER_ID }),
          orderBy: [{ opened_at: 'desc' }, { id: 'desc' }],
        }),
      );
    });
  });

  describe('getDifferenceTotal', () => {
    it('suma en la base todos los cierres y conserva el signo del faltante', async () => {
      prismaMock.cash_register_sessions.aggregate = jest
        .fn()
        .mockResolvedValue({ _sum: { difference: '-22552826.00' } });
      expect(await service.getDifferenceTotal()).toEqual({ total: -22552826 });
      // Sin límite ni página: son todos, no los últimos 50.
      expect(prismaMock.cash_register_sessions.aggregate).toHaveBeenCalledWith({
        _sum: { difference: true },
      });
    });

    it('sin cierres es cero', async () => {
      prismaMock.cash_register_sessions.aggregate = jest
        .fn()
        .mockResolvedValue({ _sum: { difference: null } });
      expect(await service.getDifferenceTotal()).toEqual({ total: 0 });
    });
  });

  describe('suspendSession — B27', () => {
    it('busca la sesión acotada por store_id', async () => {
      prismaMock.cash_register_sessions.findFirst
        .mockResolvedValueOnce(OPEN_SESSION)
        .mockResolvedValueOnce({ ...OPEN_SESSION, status: 'suspended' });

      await service.suspendSession(SESSION_ID);

      expect(prismaMock.cash_register_sessions.findFirst).toHaveBeenNthCalledWith(
        1,
        { where: { id: SESSION_ID, store_id: STORE_ID } },
      );
      expect(prismaMock.cash_register_sessions.findFirst).toHaveBeenNthCalledWith(
        2,
        { where: { id: SESSION_ID, store_id: STORE_ID } },
      );
    });
  });

  describe('getPendingOrders — QUI-920', () => {
    const updated_at = new Date('2026-10-06T14:30:00.000Z');

    beforeEach(() => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({
        id: SESSION_ID,
        store_id: STORE_ID,
        pending_orders_tracking_enabled: true,
      });
      prismaMock.orders = {
        count: jest.fn().mockResolvedValueOnce(2).mockResolvedValueOnce(1).mockResolvedValueOnce(1),
        aggregate: jest.fn().mockResolvedValue({
          _sum: { remaining_balance: '125.50' },
        }),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 101,
            order_number: 'POS-101',
            state: 'processing',
            remaining_balance: '125.50',
            updated_at,
          },
        ]),
      };
    });

    it('pagina por atribución de la sesión y separa motivos sin afectar efectivo', async () => {
      const result = await service.getPendingOrders(SESSION_ID, {
        page: 2,
        limit: 1,
      } as any);

      expect(prismaMock.cash_register_sessions.findFirst).toHaveBeenCalledWith({
        where: { id: SESSION_ID, store_id: STORE_ID },
        select: {
          id: true,
          store_id: true,
          pending_orders_tracking_enabled: true,
        },
      });
      expect(prismaMock.orders.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            store_id: STORE_ID,
            origin_cash_session_id: SESSION_ID,
            state: { notIn: ['cancelled', 'refunded'] },
            OR: [
              {
                state: {
                  notIn: ['finished', 'delivered', 'cancelled', 'refunded'],
                },
              },
              { remaining_balance: { gt: 0 } },
              {
                grand_total: { gt: 0 },
                OR: [{ payment_form: { not: '2' } }, { payment_form: null }],
                payments: {
                  none: {
                    state: {
                      in: ['succeeded', 'captured', 'partially_refunded', 'refunded'],
                    },
                  },
                },
              },
            ],
          },
          skip: 1,
          take: 1,
        }),
      );
      expect(prismaMock.orders.aggregate).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        tracking_enabled: true,
        count: 2,
        operational_count: 1,
        balance_count: 1,
        balance_total: 125.5,
        page: 2,
        limit: 1,
        data: [
          {
            id: 101,
            state: 'processing',
            remaining_balance: 125.5,
            reasons: ['operational', 'balance'],
            version: updated_at.toISOString(),
          },
        ],
      });
      expect(result.data[0].fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(prismaMock.orders.findMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: expect.objectContaining({
            store_id: STORE_ID,
            origin_cash_session_id: SESSION_ID,
          }),
          select: {
            id: true,
            state: true,
            remaining_balance: true,
            updated_at: true,
            grand_total: true,
            payment_form: true,
            payments: { select: { state: true, amount: true, withheld_amount: true } },
            order_items: { select: { delivered_at: true, cancelled_at: true } },
          },
          orderBy: { id: 'asc' },
        }),
      );
      expect(prismaMock.cash_register_movements.findMany).not.toHaveBeenCalled();
    });

    it('detecta pago faltante en una orden POS aunque remaining_balance sea cero', async () => {
      const posOrder = {
        id: 204,
        order_number: 'POS-2026-0046',
        state: 'processing',
        remaining_balance: '0.00',
        grand_total: '48000.00',
        payment_form: '1',
        payments: [],
        order_items: [{ delivered_at: updated_at, cancelled_at: null }],
        updated_at,
      };
      prismaMock.orders.count
        .mockReset()
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1);
      prismaMock.orders.findMany
        .mockReset()
        .mockResolvedValueOnce([posOrder])
        .mockResolvedValueOnce([posOrder]);

      const result = await service.getPendingOrders(SESSION_ID);

      expect(result).toMatchObject({
        balance_count: 1,
        balance_total: 48000,
        data: [
          {
            order_number: 'POS-2026-0046',
            remaining_balance: 0,
            payment_required: true,
            payment_amount_due: 48000,
            all_items_delivered: true,
            reasons: ['operational', 'balance'],
          },
        ],
      });
    });

    it('cambia la huella global al cambiar una fila fuera de la página', async () => {
      const outside_page = {
        id: 102,
        state: 'delivered',
        remaining_balance: '20.00',
        updated_at,
      };
      prismaMock.orders.count.mockResolvedValue(2);
      prismaMock.orders.aggregate.mockResolvedValue({
        _sum: { remaining_balance: '20.00' },
      });
      prismaMock.orders.findMany
        .mockResolvedValueOnce([
          {
            id: 101,
            order_number: 'POS-101',
            state: 'processing',
            remaining_balance: '0.00',
            updated_at,
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 101,
            state: 'processing',
            remaining_balance: '0.00',
            updated_at,
          },
          outside_page,
        ])
        .mockResolvedValueOnce([
          {
            id: 101,
            order_number: 'POS-101',
            state: 'processing',
            remaining_balance: '0.00',
            updated_at,
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 101,
            state: 'processing',
            remaining_balance: '0.00',
            updated_at,
          },
          { ...outside_page, remaining_balance: '21.00' },
        ]);

      const first = await service.getPendingOrders(SESSION_ID, {
        page: 1,
        limit: 1,
      } as any);
      const second = await service.getPendingOrders(SESSION_ID, {
        page: 1,
        limit: 1,
      } as any);

      expect(first.data).toEqual(second.data);
      expect(first.fingerprint).not.toBe(second.fingerprint);
    });

    it('excluye canceladas y reembolsadas de las ramas de saldo (QUI-920 H1)', async () => {
      const cancelled_unpaid = {
        id: 301,
        order_number: 'POS-2026-0034',
        state: 'cancelled',
        remaining_balance: '8000.00',
        grand_total: '8000.00',
        payment_form: '1',
        payments: [],
        order_items: [],
        updated_at,
      };
      const finished_unpaid = {
        id: 302,
        order_number: 'POS-2026-0035',
        state: 'finished',
        remaining_balance: '4000.00',
        grand_total: '4000.00',
        payment_form: '1',
        payments: [],
        order_items: [],
        updated_at,
      };
      prismaMock.orders.count
        .mockReset()
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(0);
      // Aunque una fila anulada llegara a la consulta, no suma saldo.
      prismaMock.orders.findMany
        .mockReset()
        .mockResolvedValueOnce([finished_unpaid])
        .mockResolvedValueOnce([finished_unpaid, cancelled_unpaid]);

      const result = await service.getPendingOrders(SESSION_ID);

      const [count_where, rows_where, snapshot_where] = [
        prismaMock.orders.count.mock.calls[0][0].where,
        prismaMock.orders.findMany.mock.calls[0][0].where,
        prismaMock.orders.findMany.mock.calls[1][0].where,
      ];
      for (const where of [count_where, rows_where, snapshot_where]) {
        expect(where.state).toEqual({ notIn: ['cancelled', 'refunded'] });
      }
      expect(result).toMatchObject({
        count: 1,
        balance_count: 1,
        balance_total: 4000,
        data: [
          {
            order_number: 'POS-2026-0035',
            state: 'finished',
            payment_amount_due: 4000,
            reasons: ['balance'],
          },
        ],
      });
    });

    it('no consulta órdenes cuando la sesión pertenece a otra tienda', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(null);

      await expect(service.getPendingOrders(SESSION_ID)).rejects.toThrow(
        'Sesión de caja no encontrada',
      );
      expect(prismaMock.orders.findMany).not.toHaveBeenCalled();
    });

    it('expone estado legacy sin atribuir órdenes huérfanas', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({
        id: SESSION_ID,
        store_id: STORE_ID,
        pending_orders_tracking_enabled: false,
      });
      prismaMock.orders.count.mockResolvedValue(0);
      prismaMock.orders.aggregate.mockResolvedValue({ _sum: { remaining_balance: null } });
      prismaMock.orders.findMany.mockResolvedValue([]);

      const result = await service.getPendingOrders(SESSION_ID);

      expect(result.tracking_enabled).toBe(false);
      expect(result.legacy_unattributed).toMatchObject({ status: 'untracked' });
      expect(prismaMock.orders.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            store_id: STORE_ID,
            origin_cash_session_id: SESSION_ID,
          }),
        }),
      );
    });
  });

  describe('closeSession — candado de esperado rancio', () => {
    const pending_order = {
      id: 101,
      order_number: 'POS-101',
      state: 'processing',
      remaining_balance: '25.50',
      updated_at: new Date('2026-10-07T13:00:00.000Z'),
    };
    const pendingFingerprint = (order = pending_order) =>
      createHash('sha256')
        .update(
          `${order.id}:${order.state}:${Number(order.remaining_balance).toFixed(2)}:${order.updated_at.toISOString()}\n`,
        )
        .digest('hex');

    it('rechaza el cierre si hay un movimiento de venta diferido aún sin resolver', async () => {
      stubCloseFlow({});
      prismaMock.accounting_entry_failures.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 404, source_id: 101 }]);

      await expect(service.closeSession(SESSION_ID, {
        actual_closing_amount: EXPECTED_FRESH,
      } as any)).rejects.toMatchObject({ errorCode: 'CASH_SESSION_PENDING_005' });

      expect(prismaMock.accounting_entry_failures.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            handler_key: 'deferred_sale_cash_movement_v1',
            source_type: 'order.deferred_cash_movement',
            resolved_at: null,
            event_payload: { path: ['session_id'], equals: SESSION_ID },
          }),
        }),
      );
      expect(prismaMock.cash_register_sessions.updateMany).not.toHaveBeenCalled();
    });

    it('toma el lock antes de leer movimientos y pendientes, y rechaza si falta decisión', async () => {
      stubCloseFlow({});
      prismaMock.orders.findMany.mockResolvedValue([pending_order]);

      await expect(
        service.closeSession(SESSION_ID, {
          actual_closing_amount: OPENING_AMOUNT,
          expected_closing_amount_seen: EXPECTED_FRESH,
        } as any),
      ).rejects.toMatchObject({ errorCode: 'CASH_SESSION_PENDING_001' });

      expect(prismaMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prismaMock.$queryRaw.mock.invocationCallOrder[1],
      );
      expect(prismaMock.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(
        prismaMock.cash_register_movements.findMany.mock.invocationCallOrder[0],
      );
      expect(prismaMock.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(
        prismaMock.orders.findMany.mock.invocationCallOrder[0],
      );
      expect(prismaMock.cash_register_movements.create).not.toHaveBeenCalled();
      expect(prismaMock.cash_register_sessions.updateMany).not.toHaveBeenCalled();
    });

    it('no acepta resolved si las órdenes siguen pendientes', async () => {
      stubCloseFlow({});
      prismaMock.orders.findMany.mockResolvedValue([pending_order]);

      await expect(
        service.closeSession(SESSION_ID, {
          actual_closing_amount: OPENING_AMOUNT,
          pending_decision: 'resolved',
          pending_fingerprint: pendingFingerprint(),
        } as any),
      ).rejects.toMatchObject({ errorCode: 'CASH_SESSION_PENDING_002' });
      expect(prismaMock.cash_register_movements.create).not.toHaveBeenCalled();
    });

    it('aborta con fingerprint rancio sin escribir el movimiento de cierre', async () => {
      stubCloseFlow({});
      prismaMock.orders.findMany.mockResolvedValue([pending_order]);

      await expect(
        service.closeSession(SESSION_ID, {
          actual_closing_amount: OPENING_AMOUNT,
          pending_decision: 'override',
          pending_fingerprint: '0'.repeat(64),
          override_reason: 'Revisado por supervisor',
        } as any),
      ).rejects.toMatchObject({ errorCode: 'CASH_SESSION_PENDING_002' });

      expect(prismaMock.cash_register_sessions.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.cash_register_movements.create).not.toHaveBeenCalled();
    });

    it('bloquea el cierre si queda un reembolso outbox de una orden de esta sesión', async () => {
      stubCloseFlow({});
      prismaMock.orders.findMany.mockResolvedValue([]);
      prismaMock.accounting_entry_failures.findMany.mockResolvedValue([
        {
          id: 909,
          event_payload: {
            order_id: 101,
            delivery_scope: 'register_v2',
          },
        },
      ]);

      await expect(
        service.closeSession(SESSION_ID, {
          actual_closing_amount: EXPECTED_FRESH,
          expected_closing_amount_seen: EXPECTED_FRESH,
          pending_decision: 'resolved',
          pending_fingerprint: createHash('sha256').digest('hex'),
        } as any),
      ).rejects.toMatchObject({ errorCode: 'CASH_SESSION_PENDING_005' });

      expect(prismaMock.accounting_entry_failures.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            handler_key: 'refund_cash_movement_v1',
            source_type: 'refund.cash_movement',
            event_payload: {
              path: ['delivery_scope'],
              equals: 'register_v2',
            },
          }),
        }),
      );
      expect(prismaMock.cash_register_movements.create).not.toHaveBeenCalled();
      expect(prismaMock.cash_register_sessions.updateMany).not.toHaveBeenCalled();
    });

    it('cierra sin override si la única orden de la sesión está cancelada (QUI-920 H1)', async () => {
      stubCloseFlow({});
      // La consulta excluye las anuladas: Prisma no devuelve la cancelada.
      prismaMock.orders.findMany.mockResolvedValue([]);

      const closed = await service.closeSession(SESSION_ID, {
        actual_closing_amount: EXPECTED_FRESH,
        expected_closing_amount_seen: EXPECTED_FRESH,
      } as any);

      expect(closed.status).toBe('closed');
      expect(prismaMock.orders.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            store_id: STORE_ID,
            origin_cash_session_id: SESSION_ID,
            state: { notIn: ['cancelled', 'refunded'] },
          }),
        }),
      );
      const data = prismaMock.cash_register_sessions.updateMany.mock.calls.at(-1)[0].data;
      expect(data.summary.pending_orders_snapshot).toMatchObject({
        rows: [],
        decision: 'none',
      });
    });

    it('una orden finalizada con saldo sigue bloqueando el cierre directo (QUI-920)', async () => {
      stubCloseFlow({});
      prismaMock.orders.findMany.mockResolvedValue([
        { ...pending_order, state: 'finished' },
      ]);

      await expect(
        service.closeSession(SESSION_ID, {
          actual_closing_amount: EXPECTED_FRESH,
          expected_closing_amount_seen: EXPECTED_FRESH,
        } as any),
      ).rejects.toMatchObject({ errorCode: 'CASH_SESSION_PENDING_001' });
      const where = prismaMock.orders.findMany.mock.calls.at(-1)[0].where;
      expect(where.OR).toEqual(
        expect.arrayContaining([{ remaining_balance: { gt: 0 } }]),
      );
      expect(prismaMock.cash_register_sessions.updateMany).not.toHaveBeenCalled();
    });

    it('requiere motivo y congela la auditoría al permitir override', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValueOnce(OPEN_SESSION);
      prismaMock.orders.findMany.mockResolvedValue([pending_order]);
      await expect(
        service.closeSession(SESSION_ID, {
          actual_closing_amount: OPENING_AMOUNT,
          pending_decision: 'override',
          pending_fingerprint: pendingFingerprint(),
          override_reason: '   ',
        } as any),
      ).rejects.toMatchObject({ errorCode: 'CASH_SESSION_PENDING_003' });
      expect(prismaMock.cash_register_movements.create).not.toHaveBeenCalled();

      stubCloseFlow({});
      const closed = await service.closeSession(SESSION_ID, {
        actual_closing_amount: OPENING_AMOUNT,
        expected_closing_amount_seen: EXPECTED_FRESH,
        pending_decision: 'override',
        pending_fingerprint: pendingFingerprint(),
        override_reason: 'Se entrega la caja al supervisor',
      } as any);

      expect(closed.status).toBe('closed');
      const data = prismaMock.cash_register_sessions.updateMany.mock.calls.at(-1)[0].data;
      expect(data.summary.pending_orders_snapshot).toMatchObject({
        version: 1,
        status: 'tracked',
        rows: [{ id: 101, order_number: 'POS-101', state: 'processing', remaining_balance: 25.5 }],
        fingerprint: pendingFingerprint(),
        decision: 'override',
        actor_id: USER_ID,
        override_reason: 'Se entrega la caja al supervisor',
      });
      expect(prismaMock.cash_register_movements.create).toHaveBeenCalledTimes(1);
    });

    it('permite cerrar una sesión legacy sin pendientes sin motivo de excepción', async () => {
      stubCloseFlow({}, { ...OPEN_SESSION, pending_orders_tracking_enabled: false });
      const closed = await service.closeSession(SESSION_ID, {
        actual_closing_amount: OPENING_AMOUNT,
        pending_decision: 'resolved',
        pending_fingerprint: createHash('sha256').digest('hex'),
      } as any);
      expect(closed.status).toBe('closed');
      const data = prismaMock.cash_register_sessions.updateMany.mock.calls.at(-1)[0].data;
      expect(data.summary.pending_orders_snapshot).toMatchObject({
        status: 'untracked',
        rows: [],
        fingerprint: null,
        decision: 'resolved',
        override_reason: null,
      });
    });

    it('rechaza con 409 cuando el esperado visto por el cliente ya no coincide', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(
        OPEN_SESSION,
      );

      // El operario abrió el modal viendo $100.000 y contó contra esa cifra;
      // el `cash_in` de $27.000 entró mientras contaba.
      const promise = service.closeSession(SESSION_ID, {
        actual_closing_amount: OPENING_AMOUNT,
        expected_closing_amount_seen: OPENING_AMOUNT,
      } as any);

      await expect(promise).rejects.toThrow(VendixHttpException);
      await expect(promise).rejects.toMatchObject({
        errorCode: 'CASH_SESSION_EXPECTED_STALE_001',
      });

      // La lectura fresca ocurre bajo lock y el rechazo revierte la transacción.
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(prismaMock.cash_register_sessions.updateMany).not.toHaveBeenCalled();
    });

    it('expone el delta en los details para que la UI pueda explicar el rechazo', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(
        OPEN_SESSION,
      );

      await service
        .closeSession(SESSION_ID, {
          actual_closing_amount: OPENING_AMOUNT,
          expected_closing_amount_seen: OPENING_AMOUNT,
        } as any)
        .catch((error: VendixHttpException) => {
          expect(error.getStatus()).toBe(409);
          expect(error.getResponse()).toMatchObject({
            error_code: 'CASH_SESSION_EXPECTED_STALE_001',
            details: {
              expected_now: EXPECTED_FRESH,
              expected_seen: OPENING_AMOUNT,
              delta: CASH_IN_AMOUNT,
            },
          });
        });

      expect.assertions(2);
    });

    it('cierra cuando el esperado visto coincide con el fresco', async () => {
      const actual = 130000;
      stubCloseFlow({
        expected_closing_amount: EXPECTED_FRESH,
        actual_closing_amount: actual,
        difference: actual - EXPECTED_FRESH,
        closed_by: USER_ID,
      });

      const closed = await service.closeSession(SESSION_ID, {
        actual_closing_amount: actual,
        expected_closing_amount_seen: EXPECTED_FRESH,
      } as any);

      expect(closed.status).toBe('closed');
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(
        prismaMock.cash_register_sessions.updateMany,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'closed',
            expected_closing_amount: EXPECTED_FRESH,
            actual_closing_amount: actual,
            difference: 3000,
          }),
        }),
      );
      expect(event_emitter.emit).toHaveBeenCalledWith(
        'cash_register.closed',
        expect.objectContaining({ session_id: SESSION_ID, difference: 3000 }),
      );
    });

    it('tolera diferencias por debajo de un centavo (Decimal en DB vs number en JSON)', async () => {
      stubCloseFlow({
        expected_closing_amount: EXPECTED_FRESH,
        actual_closing_amount: EXPECTED_FRESH,
        difference: 0,
      });

      await expect(
        service.closeSession(SESSION_ID, {
          actual_closing_amount: EXPECTED_FRESH,
          expected_closing_amount_seen: EXPECTED_FRESH + 0.004,
        } as any),
      ).resolves.toBeDefined();

      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    });

    // F-222 — el umbral es el MISMO que el `> 0.01` original (tolera 1 centavo),
    // sólo que medido en centavos enteros (`>= 2` ¢). Los dos casos de abajo
    // fijan los dos lados del borde para que nadie lo mueva sin querer: con
    // `Math.abs` sobre floats el veredicto del centavo dependía de la MAGNITUD
    // (2425.00 − 2424.99 = 0.0100000000002 rechazaba; 13603.13 − 13603.12 =
    // 0.0099999999984 no), y eso es lo que desaparece.
    it('F-222: 1¢ de diferencia se TOLERA (el umbral original no cambia)', async () => {
      stubCloseFlow({
        expected_closing_amount: EXPECTED_FRESH,
        actual_closing_amount: EXPECTED_FRESH,
        difference: 0,
      });

      await expect(
        service.closeSession(SESSION_ID, {
          actual_closing_amount: EXPECTED_FRESH,
          expected_closing_amount_seen: EXPECTED_FRESH + 0.01,
        } as any),
      ).resolves.toBeDefined();

      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    });

    it('F-222: 2¢ de diferencia SÍ rechaza por cifra rancia', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(
        OPEN_SESSION,
      );

      const promise = service.closeSession(SESSION_ID, {
        actual_closing_amount: OPENING_AMOUNT,
        expected_closing_amount_seen: EXPECTED_FRESH + 0.02,
      } as any);

      await expect(promise).rejects.toMatchObject({
        errorCode: 'CASH_SESSION_EXPECTED_STALE_001',
      });
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    });

    it('cierra igual que antes cuando el campo no llega (compatibilidad con apps/mobile)', async () => {
      const actual = OPENING_AMOUNT;
      stubCloseFlow({
        expected_closing_amount: EXPECTED_FRESH,
        actual_closing_amount: actual,
        difference: actual - EXPECTED_FRESH,
      });

      // El saldo esperado se obtiene dentro del lock aunque el cliente no lo envíe.
      const closed = await service.closeSession(SESSION_ID, {
        actual_closing_amount: actual,
      } as any);

      expect(closed.status).toBe('closed');
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(
        prismaMock.cash_register_sessions.updateMany,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            expected_closing_amount: EXPECTED_FRESH,
            difference: -CASH_IN_AMOUNT,
          }),
        }),
      );
    });
  });

  describe('QUI-1171 — Cierre de caja ciego', () => {
    const blindSettings = (blind_close: unknown) =>
      prismaMock.store_settings.findUnique.mockResolvedValue({
        settings: { pos: { cash_register: { enabled: true, blind_close } } },
      });

    it('solo `blind_close: true` activa el cierre ciego (apagado por defecto)', async () => {
      await expect(service.isBlindClose()).resolves.toBe(false);
      blindSettings('true');
      await expect(service.isBlindClose()).resolves.toBe(false);
      blindSettings(true);
      await expect(service.isBlindClose()).resolves.toBe(true);
    });

    it('con el flag activo, el resumen de efectivo no se entrega al navegador', async () => {
      blindSettings(true);
      await expect(service.assertCashSummaryAvailable()).rejects.toMatchObject({
        errorCode: 'CASH_SESSION_BLIND_CLOSE_001',
      });
    });

    it('con el flag activo, el reporte de una caja abierta se niega (403) sin leer movimientos', async () => {
      blindSettings(true);
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(OPEN_SESSION);
      prismaMock.cash_register_movements.findMany.mockClear();

      await expect(service.getCloseReport(SESSION_ID)).rejects.toMatchObject({
        errorCode: 'CASH_SESSION_BLIND_CLOSE_001',
      });
      expect(prismaMock.cash_register_movements.findMany).not.toHaveBeenCalled();
    });

    it('GET :id/report: caja abierta con el flag → 403 sin agrupar ventas', async () => {
      blindSettings(true);
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({
        ...OPEN_SESSION,
        movements: [{ id: 1, type: 'sale', amount: 5000, payment_method: 'cash' }],
      });
      const getStoreCurrency = (service as any).settingsService.getStoreCurrency;
      getStoreCurrency.mockClear();

      await expect(service.getSessionReport(SESSION_ID)).rejects.toMatchObject({
        errorCode: 'CASH_SESSION_BLIND_CLOSE_001',
      });
      expect(getStoreCurrency).not.toHaveBeenCalled();
    });

    it('GET :id/report: sesión cerrada con el flag → reporte completo', async () => {
      blindSettings(true);
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({
        ...OPEN_SESSION,
        status: 'closed',
        movements: [{ id: 1, type: 'sale', amount: 5000, payment_method: 'cash' }],
      });

      const report = await service.getSessionReport(SESSION_ID);

      expect(report.summary.total_movements).toBe(1);
      expect(report.summary.by_type.sale).toBeDefined();
    });

    it('GET :id/report: flag apagado → caja abierta con reporte completo (igual que hoy)', async () => {
      blindSettings(false);
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({
        ...OPEN_SESSION,
        movements: [{ id: 1, type: 'sale', amount: 5000, payment_method: 'cash' }],
      });

      const report = await service.getSessionReport(SESSION_ID);

      expect(report.summary.total_movements).toBe(1);
      expect(report.summary.by_payment_method).toBeDefined();
    });

    it('resumen IA (SSE) de una caja abierta con el flag: error sin llamar a la IA ni guardar', async () => {
      blindSettings(true);
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({
        ...OPEN_SESSION,
        movements: [],
      });
      const aiEngine = { runStream: jest.fn(), run: jest.fn() };
      (service as any).aiEngine = aiEngine;
      const saveAiSummary = jest.spyOn(service as any, 'saveAiSummary');

      const events: any[] = await new Promise((resolve) => {
        const acc: any[] = [];
        service.streamClosingSummary(SESSION_ID).subscribe({
          next: (e) => acc.push(e),
          complete: () => resolve(acc),
        });
      });

      expect(events).toHaveLength(1);
      expect(JSON.parse(events[0].data).type).toBe('error');
      expect(aiEngine.runStream).not.toHaveBeenCalled();
      expect(saveAiSummary).not.toHaveBeenCalled();
    });

    it('con el flag activo, el reporte de una sesión cerrada sigue completo (Cajas y correo)', async () => {
      blindSettings(true);
      await expect(
        service.assertCloseReportAvailable('closed'),
      ).resolves.toBeUndefined();
      expect(prismaMock.store_settings.findUnique).not.toHaveBeenCalled();
      await expect(
        service.assertCloseReportAvailable('suspended'),
      ).rejects.toMatchObject({ errorCode: 'CASH_SESSION_BLIND_CLOSE_001' });
    });

    it('con el flag apagado, el reporte de una caja abierta sigue disponible', async () => {
      blindSettings(false);
      await expect(
        service.assertCloseReportAvailable('open'),
      ).resolves.toBeUndefined();
    });

    it('caja abierta con el flag: solo quedan los ingresos/egresos manuales', async () => {
      blindSettings(true);
      const movements = [
        { id: 1, type: 'opening_balance' },
        { id: 2, type: 'sale' },
        { id: 3, type: 'cash_in' },
        { id: 4, type: 'refund' },
        { id: 5, type: 'cash_out' },
      ];
      await expect(
        service.visibleMovements('open', movements),
      ).resolves.toEqual([
        { id: 3, type: 'cash_in' },
        { id: 5, type: 'cash_out' },
      ]);
      await expect(
        service.visibleMovements('suspended', movements),
      ).resolves.toHaveLength(2);
    });

    it('caja cerrada o flag apagado: todos los movimientos', async () => {
      const movements = [{ type: 'sale' }, { type: 'cash_in' }];
      blindSettings(true);
      await expect(
        service.visibleMovements('closed', movements),
      ).resolves.toBe(movements);
      blindSettings(false);
      await expect(
        service.visibleMovements('open', movements),
      ).resolves.toBe(movements);
    });

    describe('movimientos de la sesión (QUI-1396)', () => {
      const MOVEMENTS = [
        { id: 1, type: 'opening_balance' },
        { id: 2, type: 'sale' },
        { id: 3, type: 'cash_in' },
        { id: 4, type: 'cash_out' },
      ];
      const session = (status: string | null) =>
        prismaMock.cash_register_sessions.findFirst.mockResolvedValue(
          status && { status },
        );
      beforeEach(() => {
        (service as any).movements_service = {
          findBySession: jest.fn().mockResolvedValue(MOVEMENTS),
        };
      });

      it.each(['open', 'suspended'])(
        'caja %s con cierre ciego: solo los manuales',
        async (status) => {
          blindSettings(true);
          session(status);
          const rows = await service.getVisibleSessionMovements(SESSION_ID);
          expect(rows.map((m) => m.id)).toEqual([3, 4]);
        },
      );

      it('caja cerrada o cierre normal: todos, en el mismo orden', async () => {
        blindSettings(true);
        session('closed');
        await expect(
          service.getVisibleSessionMovements(SESSION_ID),
        ).resolves.toEqual(MOVEMENTS);
        blindSettings(false);
        session('open');
        await expect(
          service.getVisibleSessionMovements(SESSION_ID),
        ).resolves.toEqual(MOVEMENTS);
      });

      it('sesión de otra tienda: 404, sin entregar movimientos', async () => {
        session(null);
        await expect(
          service.getVisibleSessionMovements(SESSION_ID),
        ).rejects.toMatchObject({ status: 404 });
      });

      it('si no se puede leer la regla, no se entrega nada', async () => {
        session('open');
        prismaMock.store_settings.findUnique.mockRejectedValue(new Error('db'));
        await expect(
          service.getVisibleSessionMovements(SESSION_ID),
        ).rejects.toThrow('db');
      });

      it('mira el interruptor sin armar toda la configuración', async () => {
        blindSettings(true);
        session('open');
        await service.getVisibleSessionMovements(SESSION_ID);
        expect(
          (service as any).settingsService.getSettings,
        ).not.toHaveBeenCalled();
      });
    });

    it('con el flag apagado, el resumen de efectivo sigue disponible', async () => {
      blindSettings(false);
      await expect(service.assertCashSummaryAvailable()).resolves.toBeUndefined();
    });

    it('cierre ciego: el servidor calcula el esperado y la diferencia sin esperado del cliente', async () => {
      blindSettings(true);
      const actual = 120000;
      stubCloseFlow({
        expected_closing_amount: EXPECTED_FRESH,
        actual_closing_amount: actual,
        difference: actual - EXPECTED_FRESH,
        closed_by: USER_ID,
      });

      await service.closeSession(SESSION_ID, {
        actual_closing_amount: actual,
      } as any);

      expect(prismaMock.cash_register_sessions.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'closed',
            expected_closing_amount: EXPECTED_FRESH,
            actual_closing_amount: actual,
            difference: actual - EXPECTED_FRESH,
            // Con el cierre queda guardado que falta avisarlo y con qué modo.
            summary: expect.objectContaining({ close_notice: { blind_close: true } }),
          }),
        }),
      );
      expect(event_emitter.emit).toHaveBeenCalledWith(
        'cash_register.closed',
        expect.objectContaining({
          session_id: SESSION_ID,
          blind_close: true,
          expected_amount: EXPECTED_FRESH,
        }),
      );
    });

    it('cierre ciego: un esperado enviado por el cliente se ignora (no hay 409 de QUI-572)', async () => {
      const actual = 127000;
      stubCloseFlow({
        expected_closing_amount: EXPECTED_FRESH,
        actual_closing_amount: actual,
        difference: 0,
        closed_by: USER_ID,
      });

      await expect(
        service.closeSession(
          SESSION_ID,
          {
            actual_closing_amount: actual,
            expected_closing_amount_seen: OPENING_AMOUNT,
          } as any,
          { blind_close: true },
        ),
      ).resolves.toMatchObject({ status: 'closed' });
      expect(prismaMock.cash_register_sessions.updateMany).toHaveBeenCalled();
    });

    it('flag apagado: el cierre emite `blind_close: false` y conserva el 409 de QUI-572', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(OPEN_SESSION);
      await expect(
        service.closeSession(SESSION_ID, {
          actual_closing_amount: OPENING_AMOUNT,
          expected_closing_amount_seen: OPENING_AMOUNT,
        } as any),
      ).rejects.toMatchObject({ errorCode: 'CASH_SESSION_EXPECTED_STALE_001' });
    });

    it('la respuesta del cierre ciego no lleva montos ni resumen', () => {
      const result = service.toBlindCloseResult({
        id: SESSION_ID,
        status: 'closed',
        cash_register_id: 3,
        closed_at: new Date('2026-12-06T18:00:00Z'),
        register: { id: 3, name: 'Caja 1', code: 'C1' } as any,
        expected_closing_amount: EXPECTED_FRESH,
        actual_closing_amount: 120000,
        difference: -7000,
        summary: { consolidated: {} },
      } as any);

      expect(result).toEqual({
        id: SESSION_ID,
        status: 'closed',
        cash_register_id: 3,
        closed_at: new Date('2026-12-06T18:00:00Z'),
        register: { id: 3, name: 'Caja 1' },
        blind_close: true,
      });
    });
  });

  describe('getCashSummary — desglose autoritativo', () => {
    it('calcula el esperado como apertura + venta efectivo + cash_in − refund efectivo − cash_out', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(
        OPEN_SESSION,
      );
      prismaMock.cash_register_movements.findMany.mockResolvedValue([
        { type: 'opening_balance', amount: OPENING_AMOUNT, payment_method: 'cash' },
        { type: 'sale', amount: 50000, payment_method: 'cash' },
        { type: 'sale', amount: 30000, payment_method: 'card' },
        { type: 'cash_in', amount: 20000, payment_method: 'cash' },
        { type: 'refund', amount: 5000, payment_method: 'cash' },
        { type: 'cash_out', amount: 10000, payment_method: 'cash' },
      ]);

      const summary = await service.getCashSummary(SESSION_ID);

      // 100.000 + 50.000 + 20.000 − 5.000 − 10.000 = 155.000.
      // La venta con tarjeta NO participa del arqueo de efectivo.
      expect(summary.expected_cash_total).toBe(155000);
      expect(summary.opening).toBe(OPENING_AMOUNT);
      expect(summary.cash_sales).toBe(50000);
      expect(summary.cash_in).toBe(20000);
      expect(summary.cash_refunds).toBe(5000);
      expect(summary.cash_out).toBe(10000);

      // …pero sí suma en el total de ventas y en el no-efectivo.
      expect(summary.sales_total).toBe(80000);
      expect(summary.sales_count).toBe(2);
      expect(summary.non_cash_total).toBe(30000);
    });

    it('un anticipo de reserva con tarjeta queda fuera de las ventas del cierre (no es una venta)', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(
        OPEN_SESSION,
      );
      prismaMock.cash_register_movements.findMany.mockResolvedValue([
        { type: 'sale', amount: 30000, payment_method: 'card' },
        { type: 'sale', amount: 400000, payment_method: 'card', source_type: 'service_deposit', source_id: 3 },
        { type: 'refund', amount: 400000, payment_method: 'card', source_type: 'service_deposit', source_id: 4 },
        { type: 'cash_in', amount: 20000, payment_method: 'cash', source_type: 'service_deposit', source_id: 5 },
      ]);

      const summary = await service.getCashSummary(SESSION_ID);

      expect(summary.sales_total).toBe(30000);
      expect(summary.sales_count).toBe(1);
      expect(summary.non_cash_total).toBe(30000);
      expect(summary.sales_by_method).toEqual([{ method: 'card', count: 1, total: 30000 }]);
      // The cash deposit still counts in the drawer, as before.
      expect(summary.cash_in).toBe(20000);
      expect(summary.expected_cash_total).toBe(OPENING_AMOUNT + 20000);
    });

    it('suma en Decimal exacto, sin error de punto flotante (B21)', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({
        ...OPEN_SESSION,
        opening_amount: 0,
      });
      prismaMock.cash_register_movements.findMany.mockResolvedValue([
        { type: 'sale', amount: 0.1, payment_method: 'cash' },
        { type: 'sale', amount: 0.2, payment_method: 'cash' },
        { type: 'cash_in', amount: 0.1, payment_method: 'cash' },
        { type: 'cash_in', amount: 0.2, payment_method: 'cash' },
      ]);

      const summary = await service.getCashSummary(SESSION_ID);

      expect(summary.cash_sales).toBe(0.3);
      expect(summary.sales_total).toBe(0.3);
      expect(summary.cash_in).toBe(0.3);
      expect(summary.expected_cash_total).toBe(0.6);
      expect(summary.sales_by_method[0].total).toBe(0.3);
    });

    it('ordena sales_by_method con cash primero y el resto alfabético', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(
        OPEN_SESSION,
      );
      prismaMock.cash_register_movements.findMany.mockResolvedValue([
        { type: 'sale', amount: 10000, payment_method: 'transfer' },
        { type: 'sale', amount: 30000, payment_method: 'card' },
        { type: 'sale', amount: 50000, payment_method: 'cash' },
        { type: 'sale', amount: 7000, payment_method: 'card' },
      ]);

      const summary = await service.getCashSummary(SESSION_ID);

      // Orden estable entre polls: la UI refresca este endpoint y las filas no
      // deben saltar de sitio entre refrescos.
      expect(summary.sales_by_method).toEqual([
        { method: 'cash', count: 1, total: 50000 },
        { method: 'card', count: 2, total: 37000 },
        { method: 'transfer', count: 1, total: 10000 },
      ]);
    });

    it('funciona sobre una sesión ya cerrada', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({
        ...OPEN_SESSION,
        status: 'closed',
      });
      prismaMock.cash_register_movements.findMany.mockResolvedValue([
        ...REPRO_MOVEMENTS,
        { type: 'closing_balance', amount: EXPECTED_FRESH, payment_method: 'cash' },
      ]);

      const summary = await service.getCashSummary(SESSION_ID);

      // `closing_balance` no participa: la apertura ya entra por
      // `session.opening_amount` y el cierre no es un movimiento de caja.
      expect(summary.expected_cash_total).toBe(EXPECTED_FRESH);
      expect(summary.sales_total).toBe(0);
    });

    it('lanza 404 cuando la sesión no existe', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(null);

      await expect(service.getCashSummary(SESSION_ID)).rejects.toThrow(
        'Sesión de caja no encontrada',
      );
    });
  });

  /**
   * QUI-784 — el "Resumen IA del Cierre" mostraba "USD" hardcodeado para todas
   * las tiendas porque la plantilla del AI app y `formatGrouped` inyectaban `$`
   * literal. Antes del fix, la única moneda que viajaba al prompt era el símbolo
   * `$`, así que el AI interpretaba cualquier tienda como USD. Ahora la moneda
   * real de la tienda viaja al reporte y al prompt; sin esos cambios el AI sigue
   * etiquetando todo como USD por reflejo de entrenamiento.
   */
  describe('QUI-784 — moneda real viaja al resumen IA del cierre', () => {
    /**
     * `findOne` hace `findFirst` con `include.movements`, así que el mock tiene
     * que devolver una sesión con `movements: []` para que `groupMovementsByType`
     * no falle. El reporte no lee `cash_register_movements.findMany` (eso lo
     * usa `getCashSummary`).
     */
    const stubSessionWithMovements = () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({
        ...OPEN_SESSION,
        movements: [],
      });
    };

    it('getSessionReport expone currency.code de la tienda', async () => {
      stubSessionWithMovements();

      const report = await service.getSessionReport(SESSION_ID);

      expect(report.currency).toEqual({ code: 'COP', symbol: '$' });
    });

    it('USD para tienda en USD: el código cambia, el símbolo también es $', async () => {
      (service as any).settingsService.getStoreCurrency.mockResolvedValue('USD');
      stubSessionWithMovements();

      const report = await service.getSessionReport(SESSION_ID);

      expect(report.currency).toEqual({ code: 'USD', symbol: '$' });
    });

    it('EUR para tienda europea: símbolo €, código EUR', async () => {
      (service as any).settingsService.getStoreCurrency.mockResolvedValue('EUR');
      stubSessionWithMovements();

      const report = await service.getSessionReport(SESSION_ID);

      expect(report.currency).toEqual({ code: 'EUR', symbol: '€' });
    });

    it('incluye currency_code y currency_symbol explícitos para el AI app', async () => {
      stubSessionWithMovements();

      const report = await service.getSessionReport(SESSION_ID);

      expect(report.currency.code).toBe('COP');
      expect(report.currency.symbol).toBe('$');
      // El reporte ya NO depende de inferencia desde `session.register` ni de
      // valores hardcoded; el AI app debe leer esto explícitamente.
    });

    it('incluye en el resumen IA todas las órdenes que quedaron pendientes', () => {
      const section = (service as any).pendingOrdersSummarySection({
        currency: { code: 'COP', symbol: '$' },
        pending_orders_snapshot: {
          status: 'tracked',
          rows: [
            { order_number: 'POS-2026-0033', state: 'draft', grand_total: 180000, remaining_balance: 180000 },
            { order_number: 'POS-2026-0034', state: 'processing', grand_total: 95000, remaining_balance: 0 },
          ],
        },
      });

      expect(section).toContain('POS-2026-0033 · Borrador · Total $180.000 COP · Falta cobrar $180.000 COP');
      expect(section).toContain('POS-2026-0034 · En proceso · Total $95.000 COP');
      expect(section.match(/^- POS-/gm)).toHaveLength(2);
    });

    it('no afirma que no quedaron órdenes si la sesión no tenía seguimiento', () => {
      const section = (service as any).pendingOrdersSummarySection({
        pending_orders_snapshot: { status: 'untracked', rows: [] },
      });

      expect(section).toContain('No se pudo confirmar cuáles órdenes quedaron pendientes');
      expect(section).not.toContain('No quedaron órdenes pendientes.');
    });

    it('getStoreCurrency devuelve "USD" cuando SettingsService no resuelve moneda', async () => {
      // SettingsService.getStoreCurrency ya tiene try/catch interno que cae a
      // 'USD'. Este test documenta que la integración con getSessionReport
      // respeta ese fallback sin necesidad de catch adicional acá.
      (service as any).settingsService.getStoreCurrency.mockResolvedValue('USD');
      stubSessionWithMovements();

      const report = await service.getSessionReport(SESSION_ID);

      expect(report.currency).toEqual({ code: 'USD', symbol: '$' });
    });
  });

  describe('QUI-1396 — resumen con IA: reutilizar, regenerar y reconectar', () => {
    type Chunk = { type: string; content?: string; error?: string };
    let row: Record<string, unknown>;
    let runStream: jest.Mock;

    /** IA de mentira: un texto distinto por llamada, con pausa opcional. */
    const aiAnswering = (gate: Promise<void> = Promise.resolve()) => {
      let calls = 0;
      runStream = jest.fn(async function* () {
        const n = ++calls;
        yield { type: 'text', content: `Resumen ${n} ` };
        await gate;
        yield { type: 'text', content: 'listo.' };
        yield { type: 'done' };
      });
      (service as any).aiEngine = { runStream, run: jest.fn() };
    };
    const collect = (options?: { regenerate?: boolean }): Promise<Chunk[]> =>
      new Promise((resolve) => {
        const acc: Chunk[] = [];
        service.streamClosingSummary(SESSION_ID, options).subscribe({
          next: (e) => acc.push(JSON.parse(e.data as string)),
          complete: () => resolve(acc),
        });
      });
    const text = (chunks: Chunk[]) => chunks.map((c) => c.content ?? '').join('');
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    beforeEach(() => {
      row = {
        ...OPEN_SESSION,
        status: 'closed',
        actual_closing_amount: 127000,
        movements: REPRO_MOVEMENTS,
        ai_summary: null,
        ai_summary_fingerprint: null,
      };
      // La fila «vive»: lo que se guarda es lo que lee la siguiente apertura.
      prismaMock.cash_register_sessions.findFirst.mockImplementation(async () => ({ ...row }));
      prismaMock.cash_register_sessions.updateMany.mockImplementation(async ({ data }: any) => {
        Object.assign(row, data);
        return { count: 1 };
      });
      aiAnswering();
    });

    it('volver a abrirlo muestra el guardado, idéntico, sin llamar a la IA', async () => {
      const first = await collect();
      const second = await collect();

      expect(runStream).toHaveBeenCalledTimes(1);
      expect(text(first)).toBe('Resumen 1 listo.');
      expect(second).toEqual([
        { type: 'text', content: 'Resumen 1 listo.' },
        { type: 'done' },
      ]);
    });

    it('«Generar de nuevo» llama a la IA y reemplaza el guardado', async () => {
      await collect();
      const again = await collect({ regenerate: true });

      expect(runStream).toHaveBeenCalledTimes(2);
      expect(text(again)).toBe('Resumen 2 listo.');
      expect(row.ai_summary).toBe('Resumen 2 listo.');
    });

    it('si el cierre cambió (o el resumen es anterior a la huella) se genera otro', async () => {
      await collect();
      row.movements = [
        ...REPRO_MOVEMENTS,
        { type: 'refund', amount: 5000, payment_method: 'cash' },
      ];
      expect(text(await collect())).toBe('Resumen 2 listo.');

      row.ai_summary_fingerprint = null;
      expect(text(await collect())).toBe('Resumen 3 listo.');
    });

    it('una conexión que se corta y vuelve se une a la misma generación, que igual se guarda', async () => {
      let release!: () => void;
      aiAnswering(new Promise<void>((resolve) => (release = resolve)));

      const cut = service.streamClosingSummary(SESSION_ID).subscribe();
      await settle();
      cut.unsubscribe();
      const back = collect();
      await settle();
      release();

      expect(text(await back)).toBe('Resumen 1 listo.');
      expect(runStream).toHaveBeenCalledTimes(1);
      expect(row.ai_summary).toBe('Resumen 1 listo.');
    });

    it('un resumen sin texto de la IA no se reutiliza', async () => {
      row.summary = { pending_orders_snapshot: { status: 'tracked', rows: [] } };
      runStream = jest.fn(async function* () {
        yield { type: 'done' };
      });
      (service as any).aiEngine = { runStream, run: jest.fn() };

      await collect();
      expect(row.ai_summary).toContain('No quedaron órdenes pendientes.');
      expect(row.ai_summary_fingerprint).toBeNull();
      await collect();
      expect(runStream).toHaveBeenCalledTimes(2);
    });

    it('un error de la IA llega a la pantalla y no se guarda', async () => {
      runStream = jest.fn(async function* () {
        yield { type: 'error', error: 'Sin cupo' };
      });
      (service as any).aiEngine = { runStream, run: jest.fn() };

      expect(await collect()).toEqual([{ type: 'error', error: 'Sin cupo' }]);
      expect(row.ai_summary).toBeNull();
    });

    it('reconectar mientras se regenera sigue el nuevo, no el guardado', async () => {
      await collect();
      let release!: () => void;
      aiAnswering(new Promise<void>((resolve) => (release = resolve)));

      const cut = service.streamClosingSummary(SESSION_ID, { regenerate: true }).subscribe();
      await settle();
      cut.unsubscribe();
      row.ai_summary = 'Resumen viejo';
      const back = collect();
      await settle();
      release();

      expect(text(await back)).toBe('Resumen 1 listo.');
      expect(runStream).toHaveBeenCalledTimes(1);
    });

    describe('IA colgada', () => {
      const STALLED = expect.stringContaining('tardó demasiado');
      beforeEach(() => jest.useFakeTimers({ doNotFake: ['setImmediate'] }));
      afterEach(() => jest.useRealTimers());

      it('avisa al minuto, cancela la llamada y reintentar empieza de nuevo', async () => {
        aiAnswering(new Promise<void>(() => undefined));
        const run = (service as any).aiEngine.run;

        const hung = collect();
        await settle();
        await jest.advanceTimersByTimeAsync(60_000);

        expect((await hung).at(-1)).toEqual({ type: 'error', error: STALLED });
        expect((runStream.mock.calls[0] as any[])[3].signal.aborted).toBe(true);
        expect(run).not.toHaveBeenCalled();
        expect(row.ai_summary).toBeNull();

        aiAnswering();
        expect(text(await collect())).toBe('Resumen 1 listo.');
        expect(runStream).toHaveBeenCalledTimes(1);
      });

      it('el plazo vuelve a empezar con cada texto: uno lento pero vivo termina', async () => {
        runStream = jest.fn(async function* () {
          for (const content of ['a', 'b', 'c']) {
            await new Promise((resolve) => setTimeout(resolve, 45_000));
            yield { type: 'text', content };
          }
          yield { type: 'done' };
        });
        (service as any).aiEngine = { runStream, run: jest.fn() };

        const slow = collect();
        await settle();
        await jest.advanceTimersByTimeAsync(135_000);

        expect(text(await slow)).toBe('abc');
      });

      it('el intento sin streaming tiene el mismo plazo', async () => {
        runStream = jest.fn(async function* () {
          throw new Error('sin streaming');
        });
        const run = jest.fn(() => new Promise(() => undefined));
        (service as any).aiEngine = { runStream, run };

        const hung = collect();
        await settle();
        await jest.advanceTimersByTimeAsync(60_000);

        expect(await hung).toEqual([{ type: 'error', error: STALLED }]);
        expect(run).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('getCloseReport — cierre consolidado', () => {
    const ORDER_A = 501; // con domicilio con impuesto
    const ORDER_B = 502; // reembolsada
    const rows = {
      orders: [
        {
          id: ORDER_A,
          subtotal_amount: 100000,
          discount_amount: 10000,
          tax_amount: 7200,
          shipping_cost: 10800, // BRUTO: 10.000 neto + 800 de impuesto
          shipping_tax_amount: 800,
          tip_amount: 2000,
          grand_total: 110000,
          coupon_code: null,
        },
        {
          id: ORDER_B,
          subtotal_amount: 50000,
          discount_amount: 0,
          tax_amount: 4000,
          shipping_cost: 0,
          shipping_tax_amount: 0,
          tip_amount: 0,
          grand_total: 54000,
          coupon_code: null,
        },
      ],
    };

    beforeEach(() => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({
        ...OPEN_SESSION,
        opened_at: new Date('2026-09-28T13:00:00Z'),
        closed_at: null,
        opened_by: USER_ID,
        closed_by: null,
        register: null,
      });
      prismaMock.cash_register_movements.findMany.mockResolvedValue([
        { id: 1, type: 'sale', amount: 110000, payment_method: 'cash', order_id: ORDER_A, session_id: SESSION_ID, created_at: new Date('2026-09-28T14:00:00Z') },
        { id: 2, type: 'sale', amount: 54000, payment_method: 'bank_transfer', order_id: ORDER_B, session_id: SESSION_ID, created_at: new Date('2026-09-28T15:00:00Z') },
        { id: 3, type: 'refund', amount: 54000, payment_method: 'bank_transfer', reference: 'refund:9', order_id: ORDER_B },
        { id: 4, type: 'refund', amount: 1000, payment_method: 'cash', reference: 'payment_cancelled', order_id: ORDER_A },
      ]);
      prismaMock.orders = {
        findMany: jest.fn().mockImplementation(async (args: any) => {
          if (args?.where?.remaining_balance) {
            return [
              { remaining_balance: 30000 },
              { remaining_balance: 12500.5 },
            ];
          }
          return rows.orders;
        }),
      };
      prismaMock.order_promotions = { findMany: jest.fn().mockResolvedValue([]) };
      prismaMock.coupon_uses = { findMany: jest.fn().mockResolvedValue([]) };
      prismaMock.refunds = {
        findMany: jest.fn().mockResolvedValue([
          { id: 9, amount: 54000, tax_refund: 4000, refund_method: 'bank_transfer' },
        ]),
      };
    });

    it('separa impuesto de productos y de domicilio, con envío neto y total cuadrado', async () => {
      const report = await service.getCloseReport(SESSION_ID);
      const s = report.sales;

      expect(s.product_taxes).toBe(11200);
      expect(s.shipping_taxes).toBe(800);
      expect(s.taxes).toBe(s.product_taxes + s.shipping_taxes);
      expect(s.shipping).toBe(10000);
      // Subtotal − Descuentos + Impuestos + Envíos + Propinas === Total cobrado
      expect(
        s.subtotal - s.discounts + s.taxes + s.shipping + s.tips,
      ).toBe(s.grand_total);
      expect(s.grand_total).toBe(164000);
    });

    it('bloque returns y net se derivan de los mismos valores que refunds', async () => {
      const report = await service.getCloseReport(SESSION_ID);

      expect(report.returns).toEqual({
        refunds_count: 1,
        refunds_total: 54000,
        refunds_tax: 4000,
        payments_cancelled_count: 1,
        payments_cancelled_total: 1000,
      });
      expect(report.returns.refunds_total).toBe(report.refunds.total);
      expect(report.returns.payments_cancelled_total).toBe(
        report.refunds.payment_cancellations.total,
      );
      expect(report.net.net_sales).toBe(164000 - 54000 - 1000);
      expect(report.net.net_taxes).toBe(report.sales.taxes - 4000);
    });

    it('QUI-1435: un código de promoción cuenta como promoción, no como cupón', async () => {
      const report = async (coupon_code: string) => {
        prismaMock.orders.findMany.mockImplementation(async (args: any) =>
          args?.where?.remaining_balance ? [] : [{ ...rows.orders[0], coupon_id: null, coupon_code }],
        );
        prismaMock.order_promotions.findMany.mockResolvedValue([
          { order_id: ORDER_A, discount_amount: 10000, promotions: { name: 'Martes', code: 'Martes10' } },
        ]);
        return (await service.getCloseReport(SESSION_ID)).discounts;
      };
      expect(await report('MARTES10')).toMatchObject({
        promotions: [expect.objectContaining({ count: 1, total: 10000 })], coupons: [],
      });
      // Un cupón antiguo sin registro de uso se sigue contando.
      expect((await report('OTRO')).coupons).toHaveLength(1);
    });

    it('net no resta otra vez lo reembolsado antes de entregar, y sí lo demás', async () => {
      // ORDER_B (54.000 con 4.000 de impuesto) se reembolsó completa antes de
      // entregar: su total ya es 0. ORDER_A devolvió 2.700 tras la entrega.
      const orders = [rows.orders[0], { ...rows.orders[1], subtotal_amount: 0, tax_amount: 0, grand_total: 0 }];
      prismaMock.orders.findMany.mockImplementation(async (args: any) =>
        args?.where?.remaining_balance ? [] : orders,
      );
      prismaMock.refunds.findMany.mockResolvedValue([
        { id: 9, amount: 54000, tax_refund: 4000, refund_method: 'bank_transfer',
          refund_items: [{ refund_amount: 54000, tax_amount: 4000, order_items: { cancelled_at: new Date() } }] },
        { id: 10, amount: 2700, tax_refund: 200, refund_method: 'cash',
          refund_items: [{ refund_amount: 2700, tax_amount: 200, order_items: { cancelled_at: null } }] },
      ]);

      const report = await service.getCloseReport(SESSION_ID);

      expect(report.net).toEqual({
        net_sales: 110000 - 2700 - 1000,
        net_taxes: 8000 - 200,
      });
      // Lo devuelto se sigue informando completo.
      expect(report.returns).toMatchObject({ refunds_total: 56700, refunds_tax: 4200 });
    });

    it('QUI-1397: net no resta otra vez lo devuelto que quedó como descuento', async () => {
      // El total de ORDER_A ya bajó 2.700; ORDER_B devolvió 5.000 que el cliente debe.
      prismaMock.refunds.findMany.mockResolvedValue([
        { id: 9, amount: 2700, tax_refund: 0, refund_method: 'cash', order_discount_amount: 2700, refund_items: [] },
        { id: 10, amount: 5000, tax_refund: 0, refund_method: 'cash', order_discount_amount: 0, refund_items: [] },
      ]);

      const report = await service.getCloseReport(SESSION_ID);

      expect(report.net.net_sales).toBe(164000 - 5000 - 1000);
      expect(report.returns).toMatchObject({ refunds_total: 7700 });
    });

    it('QUI-1397: lo que el cliente quedó debiendo no baja la venta neta; en un pedido cancelado, sí', async () => {
      const owed = (id: number, order_id: number, amount: number) => ({
        id, order_id, amount, tax_refund: 0, refund_method: 'cash', order_effect: 'owed', order_discount_amount: 0, refund_items: [],
      });
      const others = [{ id: 77, state: 'cancelled' }, { id: 78, state: 'finished' }];
      prismaMock.orders.findMany.mockImplementation(async (args: any) =>
        args?.where?.remaining_balance ? [] : args?.where?.id?.in?.includes(77) ? others : rows.orders);
      prismaMock.refunds.findMany.mockResolvedValue([
        owed(9, ORDER_A, 20000), owed(10, 77, 3000), owed(11, 78, 4000),
      ]);

      const report = await service.getCloseReport(SESSION_ID);

      expect(report.net.net_sales).toBe(164000 - 3000 - 1000);
      // El dinero que salió se sigue informando completo.
      expect(report.returns).toMatchObject({ refunds_total: 27000 });
    });

    it('pending_collection cuenta órdenes shipped/delivered con saldo', async () => {
      const report = await service.getCloseReport(SESSION_ID);

      expect(report.pending_collection).toEqual({ count: 2, total: 42500.5 });
      const call = prismaMock.orders.findMany.mock.calls.find(
        (c: any[]) => c[0]?.where?.origin_cash_session_id,
      );
      expect(call[0].where.origin_cash_session_id).toBe(SESSION_ID);
      expect(call[0].where.remaining_balance).toEqual({ gt: 0.01 });
    });

    it('pending_collection cerrado reproduce la foto del cierre sin consultar órdenes actuales', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({
        ...OPEN_SESSION,
        status: 'closed',
        summary: {
          pending_orders_snapshot: {
            rows: [
              { id: 1, remaining_balance: 125.5 },
              { id: 2, remaining_balance: 0 },
            ],
          },
        },
        opened_at: new Date('2026-09-28T13:00:00Z'),
        closed_at: new Date('2026-09-28T18:00:00Z'),
        opened_by: USER_ID,
        closed_by: USER_ID,
        register: null,
      });

      const report = await service.getCloseReport(SESSION_ID);

      expect(report.pending_collection).toEqual({ count: 1, total: 125.5 });
      expect(
        prismaMock.orders.findMany.mock.calls.some(
          (call: any[]) => call[0]?.where?.origin_cash_session_id,
        ),
      ).toBe(false);
    });
  });

  describe('getCloseReport — consolidado por método, salidas e integridad', () => {
    const T = (h: number) => new Date(`2026-09-28T${h}:00:00Z`);
    const base = {
      ...OPEN_SESSION,
      opened_at: T(13),
      closed_at: null,
      opened_by: USER_ID,
      closed_by: null,
      register: null,
    };
    const movs = [
      { id: 1, type: 'sale', amount: 100000, payment_method: 'cash', order_id: 1, session_id: SESSION_ID, created_at: T(14) },
      { id: 2, type: 'sale', amount: 60000, payment_method: 'card', order_id: 2, session_id: SESSION_ID, created_at: T(14) },
      { id: 3, type: 'sale', amount: 40000, payment_method: 'bank_transfer', order_id: 3, session_id: SESSION_ID, created_at: T(15) },
      { id: 4, type: 'refund', amount: 5000, payment_method: 'cash', reference: 'refund:9', order_id: 1, notes: null, created_at: T(16), user_id: 9 },
      { id: 5, type: 'refund', amount: 60000, payment_method: 'card', reference: 'payment_cancelled', order_id: 2, created_at: T(17) },
      { id: 6, type: 'cash_out', amount: 7000, payment_method: 'cash', reference: 'Cancelación orden #X', notes: 'Devolución de efectivo por cancelación de la orden #X', order_id: 3, created_at: T(18) },
      { id: 7, type: 'cash_out', amount: 3000, payment_method: 'cash', reference: null, notes: 'Compra hielo', created_at: T(19) },
      { id: 8, type: 'cash_in', amount: 2000, payment_method: 'cash', created_at: T(20) },
      { id: 9, type: 'opening_balance', amount: OPENING_AMOUNT, payment_method: 'cash' },
    ];

    const wire = (session: any, orders: any[]) => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(session);
      prismaMock.cash_register_movements.findMany.mockResolvedValue(movs);
      prismaMock.orders = {
        findMany: jest.fn().mockImplementation(async (args: any) => {
          if (args?.where?.state) return [];
          return orders;
        }),
      };
      prismaMock.order_promotions = { findMany: jest.fn().mockResolvedValue([]) };
      prismaMock.coupon_uses = { findMany: jest.fn().mockResolvedValue([]) };
      prismaMock.refunds = {
        findMany: jest.fn().mockResolvedValue([{ id: 9, reason: 'Producto dañado', amount: 5000 }]),
      };
    };
    const ord = (id: number, total: number, state = 'finished') => ({
      id, order_number: `ORD-${id}`, state, subtotal_amount: total, discount_amount: 0,
      tax_amount: 0, shipping_cost: 0, shipping_tax_amount: 0, tip_amount: 0, grand_total: total, coupon_code: null,
    });

    it('arma filas por método y la fila cash coincide con el esperado vigente', async () => {
      wire(base, [ord(1, 100000), ord(2, 60000, 'cancelled'), ord(3, 40000, 'refunded')]);
      const report = await service.getCloseReport(SESSION_ID);
      const cash = report.consolidated.rows[0];
      expect(cash.method).toBe('cash');
      expect(cash).toMatchObject({
        sales: 100000, cash_in: 2000, entered: 102000,
        refunds: 5000, cancellations: 7000, withdrawals: 3000, exited: 15000,
        expected: 187000, counted: null, difference: null,
      });
      // esperado vigente: 100000 + 100000 + 2000 − 5000 − (7000 + 3000)
      expect(cash.expected).toBe(
        (await service.getCashSummary(SESSION_ID)).expected_cash_total,
      );
      expect(report.cash.expected).toBe(cash.expected);
      const card = report.consolidated.rows.find((r) => r.method === 'card')!;
      expect(card).toMatchObject({ entered: 60000, exited: 60000, expected: 0, counted: null });
      const bank = report.consolidated.rows.find((r) => r.method === 'bank_transfer')!;
      expect(bank.expected).toBe(40000);
      expect(report.consolidated.rows.map((r) => r.method)).toEqual(['cash', 'card', 'bank_transfer']);
      expect(report.consolidated.totals).toEqual({ entered: 202000, exited: 75000, expected: 227000 });
      expect(report.cash_breakdown).toMatchObject({
        opening: 100000, sales: 100000, cash_in: 2000, refunds: 5000,
        cancellations: 7000, withdrawals: 3000, expected: 187000,
      });
    });

    it('lista única de salidas con tipo, orden, motivo y usuario', async () => {
      wire(base, [ord(1, 100000), ord(2, 60000, 'cancelled'), ord(3, 40000, 'refunded')]);
      const { outflows } = await service.getCloseReport(SESSION_ID);
      expect(outflows.map((o) => [o.id, o.kind, o.payment_method, o.amount])).toEqual([
        [4, 'refund', 'cash', 5000],
        [5, 'cancellation', 'card', 60000],
        [6, 'cancellation', 'cash', 7000],
        [7, 'withdrawal', 'cash', 3000],
      ]);
      expect(outflows[0]).toMatchObject({ reason: 'Producto dañado', user_name: 'Ana Paz', order_number: 'ORD-1' });
      // Quien abrió y quien movió dinero salen de una sola lectura.
      expect(prismaMock.users.findMany).toHaveBeenCalledTimes(1);
      expect(outflows[3].reason).toBe('Compra hielo');
    });

    it('outflow withdrawal expone reference y notes y conserva reason', async () => {
      wire(base, [ord(1, 100000)]);
      prismaMock.cash_register_movements.findMany.mockResolvedValue([
        ...movs,
        { id: 10, type: 'cash_out', amount: 1500, payment_method: 'cash', reference: '  Taxi  ', notes: ' Mensajero ', created_at: T(21) },
      ]);
      const { outflows } = await service.getCloseReport(SESSION_ID);
      const w = outflows.find((o) => o.id === 10)!;
      expect(w).toMatchObject({ kind: 'withdrawal', reference: 'Taxi', notes: 'Mensajero', reason: ' Mensajero ' });
    });

    it('anticipo de reserva con tarjeta: entra a la fila de su método como ingreso, no como venta (S14)', async () => {
      wire(base, [ord(1, 100000), ord(2, 60000, 'cancelled'), ord(3, 40000, 'refunded')]);
      prismaMock.cash_register_movements.findMany.mockResolvedValue([
        ...movs,
        { id: 30, type: 'sale', amount: 400000, payment_method: 'card', source_type: 'service_deposit', order_id: null, reference: 'Anticipo reserva #77', notes: 'Anticipo consumible', created_at: T(21) },
      ]);
      const report = await service.getCloseReport(SESSION_ID);
      expect(report.sales_summary).toMatchObject({ payments_count: 3, grand_total: 200000 });
      expect(report.sales.payments_count).toBe(3);
      const card = report.consolidated.rows.find((r) => r.method === 'card')!;
      expect(card).toMatchObject({ sales: 60000, cash_in: 400000, entered: 460000, exited: 60000, expected: 400000 });
      expect(report.consolidated.rows[0]).toMatchObject({ method: 'cash', sales: 100000, cash_in: 2000, expected: 187000 });
      expect(report.integrity.notes.some((n) => n.includes('consolidado'))).toBe(false);
      expect(report.inflows.find((i) => i.id === 30)).toMatchObject({ amount: 400000, payment_method: 'card', notes: 'Anticipo consumible' });
      expect(report.inflows.find((i) => i.id === 8)).toMatchObject({ payment_method: 'cash' });
    });

    it('cash_out manual con referencia "Cancelación orden…" es retiro visible', async () => {
      wire(base, [ord(1, 100000)]);
      prismaMock.cash_register_movements.findMany.mockResolvedValue([
        ...movs,
        { id: 12, type: 'cash_out', amount: 4000, payment_method: 'cash', reference: 'Cancelación orden de proveedor', notes: 'Anticipo devuelto', created_at: T(21) },
      ]);
      const report = await service.getCloseReport(SESSION_ID);
      expect(report.outflows.find((o) => o.id === 12)).toMatchObject({
        kind: 'withdrawal', reference: 'Cancelación orden de proveedor', notes: 'Anticipo devuelto',
      });
      expect(report.outflows.find((o) => o.id === 6)!.kind).toBe('cancellation');
      expect(report.cash_breakdown).toMatchObject({ cancellations: 7000, withdrawals: 7000 });
    });

    it('referencias internas no se exponen como reference', async () => {
      wire(base, [ord(1, 100000)]);
      prismaMock.cash_register_movements.findMany.mockResolvedValue([
        ...movs,
        { id: 11, type: 'refund', amount: 100, payment_method: 'cash', reference: 'order_cancelled', created_at: T(21) },
      ]);
      const { outflows } = await service.getCloseReport(SESSION_ID);
      expect(outflows.find((o) => o.id === 4)!.reference).toBeNull(); // refund:9
      expect(outflows.find((o) => o.id === 5)!.reference).toBeNull(); // payment_cancelled
      expect(outflows.find((o) => o.id === 11)!.reference).toBeNull(); // order_cancelled
      expect(outflows.find((o) => o.id === 7)!.reference).toBeNull(); // sin reference
      expect(outflows.find((o) => o.id === 6)!.reference).toBeNull(); // cash_out legado
      expect(humanCashReference('dispatch_route:1:stop:2')).toBeNull();
      expect(humanCashReference('   ')).toBeNull();
    });

    it('inflows lista los cash_in con reference/notes ordenados', async () => {
      wire(base, [ord(1, 100000)]);
      prismaMock.cash_register_movements.findMany.mockResolvedValue([
        { id: 21, type: 'cash_in', amount: 500, payment_method: 'cash', reference: 'Cambio', notes: 'Billetes', created_at: T(22), user_id: 9 },
        ...movs,
        { id: 20, type: 'cash_in', amount: 300.456, payment_method: 'cash', reference: 'refund:3', notes: null, created_at: T(20) },
      ]);
      const { inflows } = await service.getCloseReport(SESSION_ID);
      expect(inflows).toEqual([
        { id: 8, at: T(20).toISOString(), amount: 2000, reference: null, notes: null, user_name: null, payment_method: 'cash' },
        { id: 20, at: T(20).toISOString(), amount: 300.46, reference: null, notes: null, user_name: null, payment_method: 'cash' },
        { id: 21, at: T(22).toISOString(), amount: 500, reference: 'Cambio', notes: 'Billetes', user_name: 'Ana Paz', payment_method: 'cash' },
      ]);
    });

    it('sesión cerrada con snapshot viejo: enriquece reference/notes/inflows sin escribir', async () => {
      const snapshot = {
        outflows: [
          { id: 7, at: T(19).toISOString(), kind: 'withdrawal', order_id: null, order_number: null, payment_method: 'cash', amount: 3000, reason: 'Compra hielo', user_name: null },
          { id: 999, at: T(19).toISOString(), kind: 'withdrawal', order_id: null, order_number: null, payment_method: 'cash', amount: 1, reason: null, user_name: null },
        ],
      };
      wire({ ...base, status: 'closed', closed_at: T(21), actual_closing_amount: 187000, expected_closing_amount: 187000, difference: 0, summary: snapshot }, [ord(1, 100000)]);
      prismaMock.cash_register_movements.findMany.mockResolvedValue(
        movs.map((m) => (m.id === 7 ? { ...m, reference: 'Hielo', notes: 'Compra hielo' } : m)),
      );
      prismaMock.cash_register_sessions.update = jest.fn();
      const r = await service.getCloseReport(SESSION_ID);
      expect(r.outflows[0]).toMatchObject({ id: 7, reference: 'Hielo', notes: 'Compra hielo', reason: 'Compra hielo' });
      expect(r.outflows[1]).toMatchObject({ id: 999, reference: null, notes: null });
      expect(r.inflows.map((i) => i.id)).toEqual([8]);
      expect(prismaMock.cash_register_sessions.update).not.toHaveBeenCalled();
      expect(prismaMock.cash_register_sessions.updateMany).not.toHaveBeenCalled();
    });

    it('sales_summary excluye canceladas/reembolsadas y total cobrado sale de movimientos', async () => {
      wire(base, [ord(1, 100000), ord(2, 60000, 'cancelled'), ord(3, 40000, 'refunded')]);
      const r = await service.getCloseReport(SESSION_ID);
      expect(r.sales_summary).toMatchObject({
        orders_count: 1, payments_count: 3, subtotal: 100000,
        grand_total: 200000, orders_grand_total: 100000,
        cancelled: { count: 2, total: 100000 },
      });
      expect(r.sales.orders_count).toBe(3); // bloque legado intacto
      expect(r.integrity).toEqual({ sales_match: true, notes: [] });
    });

    it('integrity marca pago parcial en vez de esconderlo', async () => {
      wire(base, [ord(1, 130000), ord(2, 60000), ord(3, 40000)]);
      const r = await service.getCloseReport(SESSION_ID);
      expect(r.integrity.sales_match).toBe(false);
      expect(r.integrity.notes.join(' ')).toContain('ORD-1');
    });

    it('QUI-1397: lo devuelto como descuento ya salió del total: sin aviso de exceso', async () => {
      wire(base, [{ ...ord(1, 80000), refunds: [{ order_discount_amount: 20000 }] }]);
      prismaMock.cash_register_movements.findMany.mockResolvedValue([
        { id: 40, type: 'sale', amount: 100000, payment_method: 'cash', order_id: 1, session_id: SESSION_ID, created_at: T(14) },
      ]);
      const r = await service.getCloseReport(SESSION_ID);
      expect(r.integrity).toEqual({ sales_match: true, notes: [] });
    });

    it('QUI-1397: lo que el cliente quedó debiendo sale como saldo pendiente, y deja de salir si lo vuelve a pagar', async () => {
      const sale = { id: 40, type: 'sale', amount: 100000, payment_method: 'cash', order_id: 1, session_id: SESSION_ID, created_at: T(14) };
      wire(base, [{ ...ord(1, 100000), refunds: [{ amount: 20000, order_effect: 'owed', order_discount_amount: 0 }] }]);
      prismaMock.cash_register_movements.findMany.mockResolvedValue([sale]);
      const owing = await service.getCloseReport(SESSION_ID);
      expect(owing.integrity.sales_match).toBe(false);
      expect(owing.integrity.notes).toEqual([expect.stringContaining('cobrado 80000 de 100000')]);

      prismaMock.cash_register_movements.findMany.mockResolvedValue([sale, { ...sale, id: 41, amount: 20000, created_at: T(15) }]);
      expect((await service.getCloseReport(SESSION_ID)).integrity).toEqual({ sales_match: true, notes: [] });
    });

    it('un cobro anulado no cuenta como pagado: sin aviso de exceso, ni al volver a cobrar', async () => {
      const paid = { id: 40, type: 'sale', amount: 110000, payment_method: 'cash', order_id: 1, session_id: SESSION_ID, created_at: T(14) };
      const voided = { id: 41, type: 'refund', amount: 110000, payment_method: 'cash', reference: 'payment_cancelled', order_id: 1, session_id: SESSION_ID, created_at: T(15) };
      const again = { ...paid, id: 42, amount: 100000, created_at: T(16) };
      wire(base, [ord(1, 100000)]);

      prismaMock.cash_register_movements.findMany.mockResolvedValue([paid, voided]);
      const pending = await service.getCloseReport(SESSION_ID);
      expect(pending.integrity.notes).toEqual([
        'Orden #ORD-1: cobrado 0 de 100000 (pago parcial o saldo pendiente).',
      ]);

      prismaMock.cash_register_movements.findMany.mockResolvedValue([paid, voided, again]);
      const recharged = await service.getCloseReport(SESSION_ID);
      expect(recharged.integrity).toEqual({ sales_match: true, notes: [] });
    });

    it('sesión cerrada con snapshot: usa el snapshot, no recalcula', async () => {
      const snapshot = {
        consolidated: { rows: [], totals: { entered: 1, exited: 2, expected: 3 } },
        cash_breakdown: { opening: 1, sales: 0, cash_in: 0, refunds: 0, cancellations: 0, withdrawals: 0, expected: 1, counted: 1, difference: 0 },
        outflows: [],
      };
      wire({ ...base, status: 'closed', closed_at: T(21), actual_closing_amount: 187000, expected_closing_amount: 187000, difference: 0, summary: snapshot }, [ord(1, 100000)]);
      const r = await service.getCloseReport(SESSION_ID);
      expect(r.consolidated).toEqual(snapshot.consolidated);
      expect(r.cash_breakdown).toEqual(snapshot.cash_breakdown);
      expect(r.outflows).toEqual([]);
    });

    describe('devolución con saldo a favor', () => {
      const walletBack = {
        id: 10, type: 'refund', amount: 9000, payment_method: 'wallet', reference: 'refund:11', order_id: 1, created_at: T(20),
      };

      it('no aparece sola como salida ni baja el total; el efectivo esperado no cambia', async () => {
        wire(base, [ord(1, 100000)]);
        const before = await service.getCloseReport(SESSION_ID);
        for (const payment_method of ['wallet', 'store_credit']) {
          wire(base, [ord(1, 100000)]);
          prismaMock.cash_register_movements.findMany.mockResolvedValue([...movs, { ...walletBack, payment_method }]);
          const after = await service.getCloseReport(SESSION_ID);
          expect(after.consolidated).toEqual(before.consolidated);
          expect(after.outflows).toEqual(before.outflows);
          expect(after.cash.expected).toBe(before.cash.expected);
        }
      });

      it('si el saldo a favor también entró en esa caja, se ven las dos', async () => {
        wire(base, [ord(1, 100000)]);
        prismaMock.cash_register_movements.findMany.mockResolvedValue([
          ...movs, { ...walletBack, id: 11, type: 'sale', reference: null }, walletBack,
        ]);
        const report = await service.getCloseReport(SESSION_ID);
        expect(report.consolidated.rows.find((r) => r.method === 'wallet')).toMatchObject({
          entered: 9000, exited: 9000, expected: 0,
        });
      });

      it('un cierre anterior sigue mostrando lo mismo', async () => {
        wire({ ...base, status: 'closed', closed_at: T(21), actual_closing_amount: 187000, summary: {} }, [ord(1, 100000)]);
        prismaMock.cash_register_movements.findMany.mockResolvedValue([...movs, walletBack]);
        const report = await service.getCloseReport(SESSION_ID);
        expect(report.consolidated.rows.find((r) => r.method === 'wallet')).toMatchObject({ exited: 9000 });
      });

      it('cerrar la caja guarda el resumen sin esa salida', async () => {
        prismaMock.cash_register_sessions.findFirst
          .mockResolvedValueOnce({ ...OPEN_SESSION })
          .mockResolvedValueOnce({ ...OPEN_SESSION, status: 'closed' });
        prismaMock.cash_register_movements.findMany.mockResolvedValue([...movs, walletBack]);
        prismaMock.orders = { findMany: jest.fn().mockResolvedValue([]) };
        prismaMock.refunds = { findMany: jest.fn().mockResolvedValue([]) };
        await service.closeSession(SESSION_ID, { actual_closing_amount: 187000 } as any);
        const { data } = prismaMock.cash_register_sessions.updateMany.mock.calls[0][0];
        expect(data.summary.consolidated.rows.map((r: any) => r.method)).not.toContain('wallet');
        expect(data.summary.outflows).toHaveLength(4);
        expect(data.expected_closing_amount).toBe(187000);
      });
    });

    it('sesión cerrada sin snapshot (vieja): calcula en vivo con counted', async () => {
      wire({ ...base, status: 'closed', closed_at: T(21), actual_closing_amount: 186000, expected_closing_amount: 187000, difference: -1000, summary: { by_type: {} } }, [ord(1, 100000)]);
      const r = await service.getCloseReport(SESSION_ID);
      expect(r.consolidated.rows[0]).toMatchObject({ counted: 186000, difference: -1000 });
      expect(r.outflows).toHaveLength(4);
    });

    it('closeSession guarda consolidated, cash_breakdown y outflows en summary sin borrar claves', async () => {
      prismaMock.cash_register_sessions.findFirst
        .mockResolvedValueOnce({ ...OPEN_SESSION, summary: { extra: 'keep' } })
        .mockResolvedValueOnce({ ...OPEN_SESSION, status: 'closed' });
      prismaMock.cash_register_movements.findMany.mockResolvedValue(movs);
      prismaMock.orders = { findMany: jest.fn().mockResolvedValue([]) };
      prismaMock.refunds = { findMany: jest.fn().mockResolvedValue([]) };
      await service.closeSession(SESSION_ID, { actual_closing_amount: 187000 } as any);
      const data = prismaMock.cash_register_sessions.updateMany.mock.calls[0][0].data;
      expect(data.summary.extra).toBe('keep');
      expect(data.summary.by_type).toBeDefined();
      expect(data.summary.consolidated.rows[0]).toMatchObject({ method: 'cash', counted: 187000, difference: 0 });
      expect(data.summary.cash_breakdown.counted).toBe(187000);
      expect(data.summary.outflows).toHaveLength(4);
      expect(data.summary.inflows).toHaveLength(1);
      expect(data.expected_closing_amount).toBe(187000);
    });
  });

  /**
   * Gate único de caja para cobros (`assertSessionForSales`): con
   * `pos.cash_register.enabled`, quien cobra debe tener SU sesión abierta
   * (`require_session_for_sales` está obsoleto y se ignora). Lo consumen `processPosPayment` (ventas, no
   * borradores), `processPayment`, `payOrder`, `registerCreditPayment` y el
   * cobro de cuentas divididas.
   */
  describe('assertSessionForSales — gate único de caja para cobros', () => {
    const withCashSettings = (cash_register: Record<string, unknown>) => {
      (service as any).settingsService.getSettings.mockResolvedValue({
        pos: { cash_register },
      });
    };

    it('switch apagado (módulo deshabilitado): no lanza ni busca sesión', async () => {
      withCashSettings({ enabled: false, require_session_for_sales: true });

      await expect(service.assertSessionForSales(USER_ID)).resolves.toBeUndefined();
      expect(
        prismaMock.cash_register_sessions.findFirst,
      ).not.toHaveBeenCalled();
    });

    it('caja activa + require_session_for_sales=false + sin sesión: igual lanza CASH_SESSION_REQUIRED_001 (flag obsoleto)', async () => {
      withCashSettings({ enabled: true, require_session_for_sales: false });
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(null);

      await expect(service.assertSessionForSales(USER_ID)).rejects.toMatchObject({
        errorCode: 'CASH_SESSION_REQUIRED_001',
      });
    });

    it('switch encendido + sesión propia: no lanza', async () => {
      withCashSettings({ enabled: true, require_session_for_sales: true });
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({
        id: SESSION_ID,
        opened_by: USER_ID,
      });

      await expect(service.assertSessionForSales(USER_ID)).resolves.toBeUndefined();
      expect(
        prismaMock.cash_register_sessions.findFirst,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            store_id: STORE_ID,
            status: 'open',
            opened_by: USER_ID,
          }),
        }),
      );
    });

    it('switch encendido + sin sesión: lanza CASH_SESSION_REQUIRED_001 (409)', async () => {
      withCashSettings({ enabled: true, require_session_for_sales: true });
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(null);

      const promise = service.assertSessionForSales(USER_ID);

      await expect(promise).rejects.toThrow(VendixHttpException);
      await expect(promise).rejects.toMatchObject({
        errorCode: 'CASH_SESSION_REQUIRED_001',
      });
      await promise.catch((error: VendixHttpException) => {
        expect(error.getStatus()).toBe(409);
        expect(error.getResponse()).toMatchObject({
          error_code: 'CASH_SESSION_REQUIRED_001',
          message: 'Abre tu caja para registrar pagos.',
        });
      });
      expect.assertions(4);
    });

    it('fail-closed: sin userId rechaza aunque haya sesiones abiertas en la tienda', async () => {
      withCashSettings({ enabled: true, require_session_for_sales: true });

      await expect(service.assertSessionForSales(undefined)).rejects.toMatchObject({
        errorCode: 'CASH_SESSION_REQUIRED_001',
      });
      // No cae al lookup de tienda de `getActiveSession` (sin `opened_by`).
      expect(
        prismaMock.cash_register_sessions.findFirst,
      ).not.toHaveBeenCalled();
    });

    const withRegisterScope = (cash_register: Record<string, unknown>) => {
      (service as any).settingsService.getSettings.mockResolvedValue({
        pos: { cash_register },
        inventory: { pos_stock_scope: 'register_location' },
      });
    };

    it('bodega de la caja: exige sesión propia aunque el switch de caja esté apagado', async () => {
      withRegisterScope({ enabled: false });
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(null);

      await expect(service.assertSessionForSales(USER_ID)).rejects.toMatchObject({
        errorCode: 'CASH_SESSION_REQUIRED_001',
      });
    });

    it('bodega de la caja: sesión en una caja sin bodega lanza CASH_REGISTER_LOCATION_REQUIRED_001', async () => {
      withRegisterScope({ enabled: true });
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({
        id: SESSION_ID,
        opened_by: USER_ID,
        register: { id: 3, location_id: null },
      });

      await expect(service.assertSessionForSales(USER_ID)).rejects.toMatchObject({
        errorCode: 'CASH_REGISTER_LOCATION_REQUIRED_001',
      });
    });

    it('bodega de la caja: sesión en caja con bodega no lanza', async () => {
      withRegisterScope({ enabled: true });
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({
        id: SESSION_ID,
        opened_by: USER_ID,
        register: { id: 3, location_id: 2 },
      });

      await expect(service.assertSessionForSales(USER_ID)).resolves.toBeUndefined();
    });
  });

  describe('openSession — bodega de la caja', () => {
    beforeEach(() => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue(null);
    });

    it('rechaza abrir una caja sin bodega con CASH_REGISTER_LOCATION_REQUIRED_001', async () => {
      (service as any).settingsService.getSettings.mockResolvedValue({
        pos: { cash_register: { enabled: true } },
        inventory: { pos_stock_scope: 'register_location' },
      });
      prismaMock.cash_registers.findFirst.mockResolvedValue({
        id: 3,
        is_active: true,
        location_id: null,
      });

      const promise = service.openSession({ cash_register_id: 3, opening_amount: 0 } as any);
      await expect(promise).rejects.toMatchObject({
        errorCode: 'CASH_REGISTER_LOCATION_REQUIRED_001',
      });
      await promise.catch((error: VendixHttpException) => {
        expect(error.getResponse()).toMatchObject({
          message:
            'Esta caja no tiene bodega asignada. Asígnale una bodega en Cajas para poder abrirla.',
        });
      });
      expect(prismaMock.cash_register_sessions.create).not.toHaveBeenCalled();
    });

    it('abre normalmente una caja sin bodega con otro alcance (sin regresión)', async () => {
      prismaMock.cash_registers.findFirst.mockResolvedValue({
        id: 3,
        is_active: true,
        location_id: null,
      });

      await service.openSession({ cash_register_id: 3, opening_amount: 0 } as any);

      expect(prismaMock.cash_register_sessions.create).toHaveBeenCalled();
    });
  });
});
