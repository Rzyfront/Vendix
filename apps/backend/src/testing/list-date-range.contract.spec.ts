import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RequestContextService } from '@common/context/request-context.service';
import { MovementsService } from '../domains/store/inventory/movements/movements.service';
import { PurchaseOrdersService } from '../domains/store/orders/purchase-orders/purchase-orders.service';
import { WalletService } from '../domains/store/wallet/wallet.service';
import { CustomersBulkEditService } from '../domains/store/customers/customers-bulk-edit.service';
import { SessionsService } from '../domains/store/cash-registers/sessions/sessions.service';
import { InvoicingService } from '../domains/store/invoicing/invoicing.service';
import { MembershipAccessService } from '../domains/store/membership-access/membership-access.service';
import { ReviewsService } from '../domains/store/reviews/reviews.service';
import { ManufacturingOrdersService } from '../domains/store/manufacturing/orders/manufacturing-orders.service';
import { resolveCreatedRange } from '../domains/store/customers/crm/conversations/crm-email-filters';
import { OrgMovementQueryDto } from '../domains/organization/inventory/movements/dto/org-movement-query.dto';
import { OrgMovementsService } from '../domains/organization/inventory/movements/org-movements.service';
import { OrganizationOrdersService } from '../domains/organization/orders/organization-orders.service';
import { OrgPayrollService } from '../domains/organization/payroll/org-payroll.service';
import { JournalEntriesService as PlatformJournalEntriesService } from '../domains/superadmin/accounting/journal-entries/journal-entries.service';
import { OrganizationAuditService } from '../domains/organization/audit/audit.service';

/**
 * Lists of the panel read `Desde`/`Hasta` as the store's own day and hour: the
 * last day counts whole and an hour narrows the result to that minute.
 */
type Where = Record<string, any>;

const GTE_DAY = new Date('2026-12-01T05:00:00.000Z');
const LTE_DAY = new Date('2026-12-13T04:59:59.999Z');
const GTE_HOUR = new Date('2026-12-01T13:00:00.000Z');
const LTE_HOUR = new Date('2026-12-12T23:30:59.999Z');

/** Service without its constructor: only the list query matters here. */
function bare<T extends object>(type: { prototype: T }, fields: object): any {
  return Object.assign(Object.create(type.prototype), fields);
}

function table(seen: Where[]) {
  return {
    findMany: async (args: { where: Where }) => {
      seen.push(args.where);
      return [];
    },
    count: async () => 0,
    groupBy: async () => [],
  };
}

const settings = {
  store_settings: {
    findFirst: async () => ({
      settings: {},
      stores: { timezone: 'America/Bogota' },
    }),
  },
};

function client(name: string, seen: Where[]): Record<string, any> {
  return {
    ...settings,
    withoutScope: () => ({ ...settings, [name]: table(seen) }),
    getScopedWhere: async () => ({}),
    getStoreIdsForOrg: async () => [1],
    manufacturing_plant_users: { findMany: async () => [] },
    [name]: table(seen),
  };
}

const LISTS: Array<{
  name: string;
  column: string;
  run: (seen: Where[], from?: string, to?: string) => Promise<unknown>;
}> = [
  {
    name: 'movimientos de inventario',
    column: 'created_at',
    run: (seen, start_date, end_date) =>
      bare(MovementsService, {
        prisma: client('inventory_movements', seen),
        movementOrigin: { describeList: async () => new Map() },
      }).findAll({ start_date, end_date }),
  },
  {
    name: 'billetera del cliente',
    column: 'created_at',
    run: (seen, date_from, date_to) =>
      bare(WalletService, {
        prisma: client('wallet_transactions', seen),
        getOrCreateWallet: async () => ({ id: 1 }),
      }).getHistory(1, { date_from, date_to }),
  },
  {
    name: 'cajas',
    column: 'opened_at',
    run: (seen, date_from, date_to) =>
      bare(SessionsService, {
        prisma: client('cash_register_sessions', seen),
      }).findAll({ date_from, date_to }),
  },
  {
    name: 'accesos',
    column: 'access_at',
    run: (seen, date_from, date_to) =>
      bare(MembershipAccessService, {
        prisma: client('membership_access_logs', seen),
        attachCustomer: async () => [],
      }).listLogs({ date_from, date_to }),
  },
  {
    name: 'reseñas de pedidos',
    column: 'created_at',
    run: (seen, date_from, date_to) =>
      bare(ReviewsService, {
        prisma: client('order_reviews', seen),
      }).findAllOrderReviews({ date_from, date_to }),
  },
  {
    name: 'órdenes de producción de planta',
    column: 'created_at',
    run: (seen, date_from, date_to) =>
      bare(ManufacturingOrdersService, {
        prisma: client('production_orders', seen),
      }).findAll({ date_from, date_to }),
  },
  {
    name: 'correos del CRM',
    column: 'created_at',
    run: async (seen, date_from, date_to) => {
      const range = await resolveCreatedRange(settings as never, 1, {
        date_from,
        date_to,
      });
      seen.push({ created_at: range });
    },
  },
  {
    name: 'movimientos de la organización',
    column: 'created_at',
    run: (seen, start_date, end_date) =>
      bare(OrgMovementsService, {
        orgPrisma: client('inventory_movements', seen),
      }).findAll({ start_date, end_date }),
  },
  {
    name: 'órdenes de la organización',
    column: 'created_at',
    run: (seen, date_from, date_to) =>
      bare(OrganizationOrdersService, {
        prisma: client('orders', seen),
        buildScopedOrdersWhere: async () => ({}),
        responseService: { paginated: () => undefined },
      }).findAll({ date_from, date_to }),
  },
  {
    name: 'auditoría de la organización',
    column: 'created_at',
    run: (seen, from_date, to_date) =>
      bare(OrganizationAuditService, {
        prismaService: client('audit_logs', seen),
      }).getAuditLogs({ from_date, to_date }),
  },
];

describe('Rango de fechas de las listas', () => {
  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 1 } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each(LISTS)('$name: días completos y horas', async ({ column, run }) => {
    const seen: Where[] = [];
    await run(seen, '2026-12-01', '2026-12-12');
    await run(seen, '2026-12-01T08:00', '2026-12-12T18:30');
    expect(seen.map((where) => where[column])).toEqual([
      { gte: GTE_DAY, lte: LTE_DAY },
      { gte: GTE_HOUR, lte: LTE_HOUR },
    ]);
  });

  it.each(LISTS)(
    '$name: sólo «Desde» o sólo «Hasta» deja libre el otro lado',
    async ({ column, run }) => {
      const seen: Where[] = [];
      await run(seen, '2026-12-01T08:00', undefined);
      await run(seen, undefined, '2026-12-12T18:30');
      expect(seen.map((where) => where[column])).toEqual([
        { gte: GTE_HOUR },
        { lte: LTE_HOUR },
      ]);
    },
  );

  it.each([
    {
      name: 'nómina de la organización',
      column: 'period_start',
      run: (seen: Where[], query: object) =>
        bare(OrgPayrollService, {
          orgPrisma: client('payroll_runs', seen),
          requireOrgId: () => 1,
        }).listRuns(query),
    },
  ])('$name: cada extremo filtra por su cuenta', async ({ column, run }) => {
    const seen: Where[] = [];
    const [date_from, date_to] = ['2026-12-01', '2026-12-12'];
    for (const query of [{ date_from }, { date_to }, { date_from, date_to }, {}]) {
      await run(seen, query);
    }
    const [gte, lte] = [new Date(date_from), new Date(date_to)];
    expect(seen.map((where) => where[column])).toEqual([
      { gte },
      { lte },
      { gte, lte },
      undefined,
    ]);
  });

  it('asientos de la plataforma: cada extremo filtra por su cuenta y el último día entra completo', async () => {
    const seen: Where[] = [];
    const service = bare(PlatformJournalEntriesService, {
      prisma: client('accounting_entries', seen),
      requireContext: async () => ({ organization_id: 1, accounting_entity_id: 1 }),
    });
    const [date_from, date_to] = ['2026-12-01', '2026-12-12'];
    for (const query of [{ date_from }, { date_to }, { date_from, date_to }, {}]) {
      await service.findAll(query);
    }
    // El 13 guardado sin hora (00:00Z) cae en la noche local del 12: no es del 12.
    const lte = { lte: LTE_DAY, not: new Date('2026-12-13T00:00:00.000Z') };
    expect(seen.map((where) => where.AND?.[0].OR[0].entry_date)).toEqual([
      { gte: GTE_DAY },
      lte,
      { gte: GTE_DAY, ...lte },
      undefined,
    ]);
  });

  it('movimientos de la organización: tienda, tipos y búsqueda se cumplen a la vez', async () => {
    const seen: Where[] = [];
    const orgPrisma = client('inventory_movements', seen);
    orgPrisma.inventory_movements = {
      ...table(seen),
      groupBy: async (args: { where: Where }) => {
        seen.push(args.where);
        return [
          { movement_type: 'sale', _count: { _all: 30 } },
          { movement_type: 'return', _count: { _all: 2 } },
        ];
      },
    };
    const query = plainToInstance(
      OrgMovementQueryDto,
      { store_id: '7', movement_type: 'sale,return', search: 'café' },
      { enableImplicitConversion: true },
    );
    expect(validateSync(query)).toEqual([]);

    const result = await bare(OrgMovementsService, {
      orgPrisma: { ...orgPrisma, getScopedWhere: async () => ({ store_id: 7 }) },
    }).findAll(query);

    const [list, cards] = seen;
    expect(cards).toEqual(list);
    expect(list.movement_type).toEqual({ in: ['sale', 'return'] });
    expect(list.OR).toBeUndefined();
    expect(list.AND).toEqual([
      {
        OR: expect.arrayContaining([
          { products: { name: { contains: 'café', mode: 'insensitive' } } },
        ]),
      },
      {
        OR: [
          { from_location: { store_id: 7 } },
          { to_location: { store_id: 7 } },
        ],
      },
    ]);
    expect(result.meta).toMatchObject({
      total: 32,
      by_type: { sale: 30, return: 2 },
    });
  });

  it('movimientos de la organización: un tipo inventado se rechaza', () => {
    const query = plainToInstance(
      OrgMovementQueryDto,
      { movement_type: 'sale,inventado' },
      { enableImplicitConversion: true },
    );
    expect(validateSync(query)).toHaveLength(1);
  });

  it('órdenes de compra: por hora, y las guardadas sólo con el día cuentan en su día', async () => {
    const seen: Where[] = [];
    await bare(PurchaseOrdersService, {
      prisma: client('purchase_orders', seen),
    }).findAll({
      search: 'OC-1',
      start_date: '2026-12-01T08:00',
      end_date: '2026-12-12T18:30',
    });
    expect(seen[0].OR).toHaveLength(4);
    expect(seen[0].AND).toEqual([
      {
        OR: [
          {
            order_date: {
              gte: GTE_HOUR,
              lte: LTE_HOUR,
              not: new Date('2026-12-13T00:00:00.000Z'),
            },
          },
          { order_date: { equals: new Date('2026-12-01T00:00:00.000Z') } },
        ],
      },
    ]);
  });

  it('selección masiva de clientes: fecha de alta en días de la tienda', async () => {
    const seen: Where[] = [];
    await bare(CustomersBulkEditService, {
      prisma: client('users', seen),
    }).listIds(1, { created_from: '2026-12-01', created_to: '2026-12-12' });
    expect(seen[0].AND).toContainEqual({
      created_at: { gte: GTE_DAY, lte: LTE_DAY },
    });
  });

  it('selección masiva de clientes: fecha de alta con hora y un solo extremo', async () => {
    const seen: Where[] = [];
    await bare(CustomersBulkEditService, {
      prisma: client('users', seen),
    }).listIds(1, { created_from: '2026-12-01T08:00' });
    expect(seen[0].AND).toContainEqual({ created_at: { gte: GTE_HOUR } });
  });

  it('facturas: la búsqueda y la fecha se cumplen a la vez', async () => {
    const seen: Where[] = [];
    await bare(InvoicingService, {
      prisma: client('invoices', seen),
      retry_queue: { getRetryStatusByInvoiceIds: async () => new Map() },
    }).findAll({
      search: 'FV1',
      date_from: '2026-12-01',
      date_to: '2026-12-12',
    });
    expect(seen[0].OR).toHaveLength(4);
    expect(seen[0].AND).toEqual([
      {
        OR: [
          {
            issue_date: {
              gte: GTE_DAY,
              lte: LTE_DAY,
              not: new Date('2026-12-13T00:00:00.000Z'),
            },
          },
          { issue_date: { equals: new Date('2026-12-01T00:00:00.000Z') } },
        ],
      },
    ]);
  });
});
