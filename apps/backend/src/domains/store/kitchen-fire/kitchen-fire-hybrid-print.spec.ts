import { KitchenFireService } from './kitchen-fire.service';
import { RequestContextService } from '../../../common/context/request-context.service';

jest.mock('../orders/order-flow/order-flow.service', () => ({
  OrderFlowService: class OrderFlowService {},
}));

/**
 * QUI-1301 — KDS híbrido: la comanda se imprime sola a lo sumo una vez por
 * ticket, solo en híbrido, solo en estaciones que imprimen y sin bloquear nunca
 * el envío ni el cambio de estado.
 */
describe('KitchenFireService — impresión de la cocina híbrida (QUI-1301)', () => {
  type Restaurant = Record<string, unknown> | null;

  function build(restaurant: Restaurant, opts: { status?: string; kdsId?: number } = {}) {
    const ticket = {
      id: 40,
      store_id: 1,
      order_id: 7,
      kds_id: opts.kdsId ?? 2,
      status: opts.status ?? 'pending',
      auto_printed_at: null as Date | null,
      items: [
        { id: 1, status: opts.status ?? 'pending', is_delivery_only: false, product_id: 100, order_item_id: 101 },
        { id: 2, status: opts.status ?? 'pending', is_delivery_only: false, product_id: 100, order_item_id: 102 },
      ],
    };
    const others = new Map<number, { id: number; kds_id: number; status: string; auto_printed_at: Date | null }>([
      [41, { id: 41, kds_id: 3, status: 'pending', auto_printed_at: null }],
      [42, { id: 42, kds_id: 2, status: 'cancelled', auto_printed_at: null }],
    ]);
    const rowById = (id: number): any => (id === 40 ? ticket : others.get(id));
    const prisma: any = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn((cb: any) => cb(prisma)),
      store_settings: {
        findFirst: jest.fn(async () =>
          restaurant === null ? null : { settings: { restaurant } },
        ),
      },
      recipes: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 1, product_id: 100, product_variant_id: null, is_active: true }]),
      },
      kitchen_tickets: {
        findFirst: jest.fn(async ({ where }: any) =>
          where.store_id === 1 && (where.id == null || where.id === 40)
            ? structuredClone(ticket)
            : null,
        ),
        findMany: jest.fn(async ({ where }: any) =>
          (where.id.in as number[])
            .map(rowById)
            .filter((r: any) => r && !where.status.notIn.includes(r.status))
            .map((r: any) => ({ id: r.id, kds_id: r.kds_id })),
        ),
        update: jest.fn(async ({ data }: any) => Object.assign(ticket, data)),
        // El candado: solo escribe si la marca está vacía.
        updateMany: jest.fn(async ({ where, data }: any) => {
          const row = rowById(where.id);
          if (
            !row ||
            where.store_id !== 1 ||
            (where.status?.in && !where.status.in.includes(row.status)) ||
            (where.auto_printed_at === null && row.auto_printed_at) ||
            (where.manual_printed_at === null && row.manual_printed_at)
          ) {
            return { count: 0 };
          }
          Object.assign(row, data);
          return { count: 1 };
        }),
      },
      kitchen_ticket_items: {
        findFirst: jest.fn(async ({ where }: any) => {
          const item = ticket.items.find((it) => it.id === where.id);
          return item
            ? { ...item, kitchen_ticket_id: 40, kitchen_ticket: { kds_id: ticket.kds_id, status: ticket.status } }
            : null;
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const rows = ticket.items.filter(
            (it) =>
              (where.id == null || it.id === where.id) &&
              (where.status == null ||
                (typeof where.status === 'string'
                  ? it.status === where.status
                  : where.status.in?.includes(it.status) ?? true)),
          );
          rows.forEach((it) => (it.status = data.status));
          return { count: rows.length };
        }),
      },
    };
    const sessions = {
      assertCanMutateStationTicket: jest.fn().mockResolvedValue(undefined),
      attributeOpenSessionToTicketConsumption: jest.fn().mockResolvedValue(undefined),
    };
    const sse = { push: jest.fn() };
    const service = new KitchenFireService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      sse as any,
      sessions as any,
    );
    /** Reclamos de impresión: no cuentan los cambios de estado del ticket. */
    const printClaims = () =>
      prisma.kitchen_tickets.updateMany.mock.calls.filter(
        ([{ where }]: any) => 'auto_printed_at' in where || 'manual_printed_at' in where,
      ).length;
    return { service, prisma, ticket, others, printClaims };
  }

  const hybrid = (print_trigger: string, screen_only_kds_ids: number[] = []) => ({
    kitchen_mode: 'hybrid',
    hybrid_printing: { print_trigger, screen_only_kds_ids },
  });

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, user_id: 9 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('al pasar a preparación', () => {
    it('imprime una sola vez: el KDS que lo inicia recibe print_comanda y queda la marca', async () => {
      const t = build(hybrid('on_preparation'));
      const first: any = await t.service.startPreparation(40, { claimAutoPrint: true });

      expect(first.status).toBe('in_preparation');
      expect(first.print_comanda).toBe(true);
      expect(t.ticket.auto_printed_at).toBeInstanceOf(Date);
    });

    it('QUI-1518: un ticket que solo tiene productos «Por entregar» no reclama comanda', async () => {
      const t = build(hybrid('on_preparation'));
      await t.service.startPreparation(40, { claimAutoPrint: true });
      const claim = t.prisma.kitchen_tickets.updateMany.mock.calls.find(
        ([{ where }]: any) => 'auto_printed_at' in where,
      )[0];
      expect(claim.where.OR).toEqual([
        { items: { none: {} } },
        { items: { some: { is_delivery_only: false } } },
      ]);
    });

    it('volver a «En espera» e iniciar otra vez no reimprime', async () => {
      const t = build(hybrid('on_preparation'));
      await t.service.startPreparation(40, { claimAutoPrint: true });
      // Revertido a espera (la marca persiste).
      t.ticket.status = 'pending';
      t.ticket.items.forEach((it) => (it.status = 'pending'));

      const again: any = await t.service.startPreparation(40, { claimAutoPrint: true });
      expect(again.status).toBe('in_preparation');
      expect(again.print_comanda).toBeUndefined();
    });

    it('doble clic o un segundo KDS: el ticket ya en preparación no vuelve a reclamar', async () => {
      const t = build(hybrid('on_preparation'));
      await t.service.startPreparation(40, { claimAutoPrint: true });
      const second: any = await t.service.startPreparation(40, { claimAutoPrint: true });
      expect(second.print_comanda).toBeUndefined();
      expect(t.printClaims()).toBe(1);
    });

    it('el primer plato marcado de un ticket pendiente también imprime (plato por plato)', async () => {
      const t = build(hybrid('on_preparation'));
      const res: any = await t.service.markTicketItemReady(1);
      expect(res.print_comanda).toBe(true);
      expect(t.ticket.items.map((it) => it.status)).toEqual(['ready', 'in_preparation']);
    });

    it('una estación de «solo pantalla» no imprime', async () => {
      const t = build(hybrid('on_preparation', [2]));
      const res: any = await t.service.startPreparation(40, { claimAutoPrint: true });
      expect(res.status).toBe('in_preparation');
      expect(res.print_comanda).toBeUndefined();
      expect(t.ticket.auto_printed_at).toBeNull();
    });

    it.each([
      ['virtual', { kitchen_mode: 'virtual', hybrid_printing: { print_trigger: 'on_preparation' } }],
      ['sin ajustes', null],
      ['híbrido manual', hybrid('manual')],
      ['híbrido al enviar', hybrid('on_fire')],
    ])('%s: iniciar no imprime', async (_label, restaurant) => {
      const t = build(restaurant as Restaurant);
      const res: any = await t.service.startPreparation(40, { claimAutoPrint: true });
      expect(res.status).toBe('in_preparation');
      expect(res.print_comanda).toBeUndefined();
      expect(t.printClaims()).toBe(0);
    });

    it('si reclamar la impresión falla, el ticket igual pasa a preparación', async () => {
      const t = build(hybrid('on_preparation'));
      const write = t.prisma.kitchen_tickets.updateMany.getMockImplementation();
      t.prisma.kitchen_tickets.updateMany.mockImplementation(async (args: any) => {
        if ('auto_printed_at' in args.where) throw new Error('db down');
        return write(args);
      });
      jest.spyOn((t.service as any).logger, 'error').mockImplementation(() => undefined);

      const res: any = await t.service.startPreparation(40, { claimAutoPrint: true });
      expect(res.status).toBe('in_preparation');
      expect(res.print_comanda).toBeUndefined();
    });
  });

  describe('al enviar a cocina (claimFirePrint)', () => {
    it('devuelve las comandas a imprimir una sola vez y salta canceladas', async () => {
      const t = build(hybrid('on_fire'));
      await expect(t.service.claimFirePrint([40, 41, 42, 40])).resolves.toEqual([40, 41]);
      // Reintento / doble clic / otra pantalla: ya reclamadas.
      await expect(t.service.claimFirePrint([40, 41])).resolves.toEqual([]);
    });

    it('por estación: solo imprimen las que no son de «solo pantalla»', async () => {
      const t = build(hybrid('on_fire', [3]));
      await expect(t.service.claimFirePrint([40, 41])).resolves.toEqual([40]);
    });

    it.each([
      ['virtual', { kitchen_mode: 'virtual' }],
      ['híbrido manual', hybrid('manual')],
      ['híbrido al pasar a preparación', hybrid('on_preparation')],
    ])('%s: no reclama nada', async (_label, restaurant) => {
      const t = build(restaurant as Restaurant);
      await expect(t.service.claimFirePrint([40, 41])).resolves.toEqual([]);
      expect(t.printClaims()).toBe(0);
    });
  });

  describe('QUI-1484 — cocina física: decide el servidor, no los ajustes de la pantalla', () => {
    it('sin la opción, imprime la pantalla que envió y no se escribe nada', async () => {
      const t = build({ kitchen_mode: 'physical' });
      await expect(t.service.claimFirePrint([40, 41, 42])).resolves.toEqual([40, 41]);
      expect(t.printClaims()).toBe(0);
    });

    it('si no se pueden leer los ajustes la petición falla: la pantalla no se queda callada', async () => {
      const t = build({ kitchen_mode: 'physical' });
      t.prisma.store_settings.findFirst.mockRejectedValueOnce(new Error('db'));
      await expect(t.service.claimFirePrint([40])).rejects.toThrow('db');
      expect(t.printClaims()).toBe(0);
    });

    it('con la opción, lo que ya está en la cola no lo imprime ninguna pantalla', async () => {
      const t = build({ kitchen_mode: 'physical', kitchen_auto_fire: { enabled: true } } as Restaurant);
      t.ticket.auto_printed_at = new Date() as any;
      await expect(t.service.claimFirePrint([40])).resolves.toEqual([]);
    });
  });

  describe('QUI-1333 — impresión manual («Imprimir comanda»)', () => {
    it('marca manual_printed_at una vez por ticket y no consume el candado automático', async () => {
      const t = build(hybrid('on_fire'));
      await expect(t.service.markManualPrint([40, 40, 0])).resolves.toEqual([40]);
      expect((t.ticket as any).manual_printed_at).toBeInstanceOf(Date);
      expect(t.ticket.auto_printed_at).toBeNull();
      // Una reimpresión conserva la primera marca.
      await expect(t.service.markManualPrint([40])).resolves.toEqual([]);
      // La impresión automática sigue disponible.
      await expect(t.service.claimFirePrint([40])).resolves.toEqual([40]);
    });

    it('sin ids válidos no escribe', async () => {
      const t = build(hybrid('on_fire'));
      await expect(t.service.markManualPrint([])).resolves.toEqual([]);
      expect(t.printClaims()).toBe(0);
    });
  });

  it('otros llamadores (p. ej. IA) inician sin consumir la impresión del KDS', async () => {
    const t = build(hybrid('on_preparation'));
    const res: any = await t.service.startPreparation(40);
    expect(res.status).toBe('in_preparation');
    expect(res.print_comanda).toBeUndefined();
    expect(t.ticket.auto_printed_at).toBeNull();
  });

  it('físico sin cambios: el ticket iniciado no reclama impresión', async () => {
    const t = build({ kitchen_mode: 'physical' });
    const res: any = await t.service.startPreparation(40, { claimAutoPrint: true });
    expect(res.print_comanda).toBeUndefined();
    expect(t.printClaims()).toBe(0);
  });
});
