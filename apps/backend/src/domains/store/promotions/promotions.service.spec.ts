import { PromotionsService } from './promotions.service';
import {
  buildPromotionClock,
  promotionDateWindowWhere,
} from './promotion-schedule.util';

/**
 * Auditoría de promociones: listado para POS (`/active`), resumen y
 * transiciones de estado evaluados en la zona horaria de la tienda.
 */
describe('PromotionsService', () => {
  let prisma: any;
  let service: PromotionsService;

  const promo = (overrides: Record<string, unknown> = {}) => ({
    id: 1,
    state: 'active',
    priority: 0,
    usage_limit: null,
    usage_count: 0,
    active_weekdays: [],
    start_date: new Date('2026-01-01T00:00:00Z'),
    end_date: null,
    ...overrides,
  });

  beforeEach(() => {
    prisma = {
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: {},
          stores: { timezone: 'America/Bogota' },
        }),
      },
      promotions: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
        update: jest.fn().mockImplementation(async ({ data }) => data),
        count: jest.fn().mockResolvedValue(0),
        aggregate: jest.fn().mockResolvedValue({ _sum: { usage_count: 0 } }),
      },
      order_promotions: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { discount_amount: 0 } }),
      },
      coupons: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(),
    };
    service = new PromotionsService(prisma);
    // Jueves 19-nov-2026 10:00 en Bogotá.
    jest.useFakeTimers().setSystemTime(new Date('2026-11-19T15:00:00Z'));
  });

  afterEach(() => jest.useRealTimers());

  describe('getActive (promos que el POS puede aplicar hoy)', () => {
    it('excluye las de otro día y las de cupo agotado, y ordena como el motor', async () => {
      prisma.promotions.findMany.mockResolvedValue([
        promo({ id: 1 }),
        promo({ id: 2, active_weekdays: [2] }), // solo martes
        promo({ id: 3, usage_limit: 5, usage_count: 5 }),
        promo({ id: 4, active_weekdays: [4] }), // jueves
      ]);
      const rows = await service.getActive();
      expect(rows.map((r: any) => r.id)).toEqual([1, 4]);
      const args = prisma.promotions.findMany.mock.calls[0][0];
      expect(args.orderBy).toEqual([{ priority: 'asc' }, { id: 'asc' }]);
      expect(args.where.state).toEqual({ in: ['active', 'scheduled'] });
    });

    // QUI-1396 — la consulta trae un margen y la vigencia la decide el reloj de
    // la tienda: tiene que quedar exactamente lo que filtraba la base.
    it.each([
      'America/Bogota',
      'America/New_York',
      'UTC',
      'Asia/Kolkata',
      'Pacific/Kiritimati', // UTC+14
      'Etc/GMT+12', // UTC-12
    ])('vigencia idéntica al filtro de la base, a cualquier hora (%s)', async (timezone) => {
      prisma.store_settings.findFirst.mockResolvedValue({ stores: { timezone } });
      const at = (day: number, hour: number, ms = 0) =>
        new Date(Date.UTC(2026, 10, day, hour) + ms);
      const dates = [15, 16, 17, 18, 19, 20, 21, 22].flatMap((day) => [
        at(day, 0),
        at(day, 9),
        at(day, 10),
        at(day, 10, 1),
        at(day, 23, 59 * 60_000 + 59_999),
      ]);
      const all = dates.flatMap((date, i) => [
        promo({ id: 1000 + i, start_date: date }),
        promo({ id: 2000 + i, end_date: date }),
      ]);
      const matches = (p: any, where: any) =>
        p.start_date <= where.start_date.lte &&
        where.OR.some(({ end_date }: any) => {
          if (end_date === null) return p.end_date === null;
          if (!p.end_date) return false;
          return end_date instanceof Date
            ? +p.end_date === +end_date
            : p.end_date >= end_date.gte;
        });
      prisma.promotions.findMany.mockImplementation(async ({ where }: any) =>
        all.filter((p) => matches(p, where)),
      );
      for (let hour = 0; hour < 24; hour++) {
        const now = at(19, hour);
        jest.setSystemTime(now);
        const expected = all.filter((p) =>
          matches(p, promotionDateWindowWhere(buildPromotionClock(now, timezone))),
        );
        const rows = await service.getActive();
        expect(rows.map((r: any) => r.id)).toEqual(expected.map((p) => p.id));
      }
    });

    it('sin zona en la tienda usa la de su configuración', async () => {
      prisma.store_settings.findFirst
        .mockResolvedValueOnce({ stores: { timezone: null } })
        .mockResolvedValueOnce({ settings: { general: { timezone: 'Asia/Tokyo' } } });
      // 15:00 UTC = 20-nov 00:00 en Tokio; en Bogotá aún es 19.
      prisma.promotions.findMany.mockResolvedValue([
        promo({ start_date: new Date('2026-11-20T00:00:00Z') }),
      ]);
      await expect(service.getActive()).resolves.toHaveLength(1);
    });
  });

  // QUI-1404 — la caja saca las que el cliente ya no puede usar.
  describe('getExhaustedForCustomer', () => {
    it('devuelve solo las que llegaron al límite del cliente, sin contar la orden abierta', async () => {
      prisma.promotions.findMany.mockResolvedValue([
        { id: 5, per_customer_limit: 1 },
        { id: 6, per_customer_limit: 2 },
        { id: 7, per_customer_limit: 1 },
      ]);
      prisma.order_promotions.groupBy = jest.fn().mockResolvedValue([
        { promotion_id: 5, _count: { _all: 1 } },
        { promotion_id: 6, _count: { _all: 1 } },
      ]);
      await expect(service.getExhaustedForCustomer(99, 700)).resolves.toEqual([5]);
      expect(prisma.order_promotions.groupBy.mock.calls[0][0].where).toEqual({
        promotion_id: { in: [5, 6, 7] },
        customer_id: 99,
        discount_amount: { gt: 0 },
        orders: { state: { notIn: ['cancelled', 'refunded'] } },
        order_id: { not: 700 },
      });
    });

    it('sin promociones con límite por cliente no cuenta usos', async () => {
      prisma.order_promotions.groupBy = jest.fn();
      await expect(service.getExhaustedForCustomer(99)).resolves.toEqual([]);
      expect(prisma.order_promotions.groupBy).not.toHaveBeenCalled();
    });
  });

  describe('activate', () => {
    it('no reactiva una promoción cancelada', async () => {
      prisma.promotions.findFirst.mockResolvedValue(promo({ state: 'cancelled' }));
      await expect(service.activate(1)).rejects.toMatchObject({
        response: { error_code: 'PROMOTION_STATE_001' },
      });
      expect(prisma.promotions.update).not.toHaveBeenCalled();
    });

    it('una promo que empieza hoy (fecha local) queda activa, no programada', async () => {
      prisma.promotions.findFirst.mockResolvedValue(
        promo({ state: 'draft', start_date: new Date('2026-11-19T00:00:00Z') }),
      );
      const result: any = await service.activate(1);
      expect(result.state).toBe('active');
    });
  });

  describe('códigos compartidos con cupones', () => {
    const dto: any = {
      name: 'Martes',
      code: 'MARTES20',
      type: 'percentage',
      value: 20,
      start_date: '2026-11-01',
    };

    it('no permite crear una promo con el código de un cupón existente', async () => {
      prisma.coupons.findFirst.mockResolvedValue({ id: 3 });
      await expect(service.create(dto)).rejects.toMatchObject({
        response: {
          error_code: 'PROMOTION_CODE_DUP_001',
          message: 'Ya existe un cupón con ese código',
        },
      });
      expect(prisma.coupons.findFirst.mock.calls[0][0].where).toEqual({
        code: { equals: 'MARTES20', mode: 'insensitive' },
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('no permite repetir el código de otra promoción', async () => {
      prisma.promotions.findFirst.mockResolvedValue({ id: 9 });
      await expect(service.create(dto)).rejects.toMatchObject({
        response: { error_code: 'PROMOTION_CODE_DUP_001' },
      });
    });
  });

  describe('resolveDraftTargets (vista previa de Vex)', () => {
    it('separa lo que sirve de lo que no, por nombre y con su razón', async () => {
      prisma.promotions.findFirst.mockResolvedValue(null);
      prisma.products = {
        findMany: jest.fn().mockResolvedValue([
          { id: 5, name: 'Café 500g', state: 'active' },
          { id: 6, name: 'Café viejo', state: 'archived' },
        ]),
      };
      await expect(
        service.resolveDraftTargets({ scope: 'product', product_ids: [5, 6, 77] }),
      ).resolves.toEqual({
        targets: [{ id: 5, name: 'Café 500g' }],
        skipped: [
          { item: 'Café viejo', reason: 'está archivado' },
          { item: 'producto #77', reason: 'no existe en esta tienda' },
        ],
        code_problem: null,
      });
    });

    it('avisa el código repetido sin lanzar error', async () => {
      prisma.coupons.findFirst.mockResolvedValue({ id: 3 });
      const result = await service.resolveDraftTargets({ scope: 'order', code: 'CAFE' });
      expect(result.code_problem).toContain('CAFE');
    });
  });

  describe('fechas al crear y editar (reloj de la tienda)', () => {
    const txWith = (tx: any) =>
      prisma.$transaction.mockImplementation(async (cb: any) => cb(tx));

    it('crear con fechas sin hora guarda el día completo de la tienda', async () => {
      const tx = {
        promotions: {
          create: jest.fn().mockImplementation(async ({ data }) => ({ id: 9, ...data })),
          findFirst: jest.fn().mockResolvedValue({ id: 9 }),
        },
        promotion_products: { createMany: jest.fn() },
        promotion_categories: { createMany: jest.fn() },
        promotion_quantity_tiers: { createMany: jest.fn() },
      };
      txWith(tx);
      prisma.promotions.findFirst.mockResolvedValue(null);
      await service.create({
        name: 'Fin de semana',
        type: 'percentage',
        value: 10,
        start_date: '2026-11-20',
        end_date: '2026-11-21',
      } as any);
      const data = tx.promotions.create.mock.calls[0][0].data;
      expect(data.start_date).toEqual(new Date('2026-11-20T00:00:00.000Z'));
      expect(data.end_date).toEqual(new Date('2026-11-21T23:59:59.999Z'));
    });

    it('editar respeta la hora explícita y permite quitar la fecha fin', async () => {
      const existing = {
        id: 9,
        scope: 'order',
        rule_type: 'flat',
        promotion_products: [],
        promotion_categories: [],
        promotion_quantity_tiers: [],
      };
      const tx = {
        promotions: {
          update: jest.fn().mockResolvedValue(existing),
          findFirst: jest.fn().mockResolvedValue(existing),
        },
        promotion_products: { deleteMany: jest.fn(), createMany: jest.fn() },
        promotion_categories: { deleteMany: jest.fn(), createMany: jest.fn() },
        promotion_quantity_tiers: { deleteMany: jest.fn(), createMany: jest.fn() },
      };
      txWith(tx);
      prisma.promotions.findFirst.mockResolvedValue(existing);

      await service.update(9, { end_date: '2026-11-21T15:00:00-05:00' } as any);
      expect(tx.promotions.update.mock.calls[0][0].data.end_date).toEqual(
        new Date('2026-11-21T15:00:00.000Z'),
      );

      await service.update(9, { end_date: null } as any);
      expect(tx.promotions.update.mock.calls[1][0].data.end_date).toBeNull();
    });
  });

  describe('getSummary', () => {
    it('cuenta como activas también las programadas cuya fecha ya llegó', async () => {
      await service.getSummary();
      const activeWhere = prisma.promotions.count.mock.calls[0][0].where;
      expect(activeWhere.state).toEqual({ in: ['active', 'scheduled'] });
    });
  });

  describe('findAll', () => {
    it('expone el estado efectivo derivado de las fechas', async () => {
      prisma.promotions.findMany.mockResolvedValue([
        promo({ id: 1, end_date: new Date('2026-11-18T00:00:00Z') }),
        promo({ id: 2, end_date: new Date('2026-11-19T00:00:00Z') }),
        promo({ id: 3, state: 'scheduled', start_date: new Date('2026-12-01T00:00:00Z') }),
        // Con hora: terminó hoy a las 09:00 (ahora son las 10:00) / termina a las 23:59.
        promo({ id: 4, end_date: new Date('2026-11-19T09:00:00Z') }),
        promo({ id: 5, end_date: new Date('2026-11-19T23:59:59.999Z') }),
      ]);
      const { data } = await service.findAll({} as any);
      expect(data.map((p: any) => p.effective_state)).toEqual([
        'expired',
        'active',
        'scheduled',
        'expired',
        'active',
      ]);
    });
  });
});
