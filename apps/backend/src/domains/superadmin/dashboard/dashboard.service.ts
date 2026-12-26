import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  vendixUserSql,
  vendixUserWhere,
  withVendixUser,
} from '@common/utils/vendix-user.util';
import { PAID_SUBSCRIPTION_WHERE } from '../subscriptions/services/subscription-metrics.service';

interface CreatedRange {
  gte: Date;
  lt?: Date;
  lte?: Date;
}

interface PeriodCounts {
  total: number;
  periods: number[];
}

interface SubscriptionTotals extends PeriodCounts {
  active: number;
  grace: number;
  suspended: number;
  mrr: Prisma.Decimal | null;
}

interface InvoiceTotals {
  pending: number;
  overdue: number;
  /** Texto para no perder decimales; null = sin facturas pagadas. */
  revenue: Array<string | null>;
}

interface TopOrganizationRow {
  id: number;
  stores_this_month: number;
  stores_last_month: number;
  revenue: Prisma.Decimal | null;
  subscription_state: string | null;
}

/** Las columnas son `timestamp` sin zona y guardan UTC: el límite va igual. */
const utc = (date: Date) =>
  Prisma.sql`${date.toISOString().slice(0, -1)}::text::timestamp`;

const inRange = (range: CreatedRange, column: Prisma.Sql) =>
  Prisma.join(
    [
      Prisma.sql`${column} >= ${utc(range.gte)}`,
      ...(range.lt ? [Prisma.sql`${column} < ${utc(range.lt)}`] : []),
      ...(range.lte ? [Prisma.sql`${column} <= ${utc(range.lte)}`] : []),
    ],
    ' AND ',
  );

const countInRange = (range: CreatedRange, column: Prisma.Sql) =>
  Prisma.sql`COUNT(*) FILTER (WHERE ${inRange(range, column)})::int`;

@Injectable()
export class DashboardService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  async getDashboardStats() {
    // TIMEZONE POLICY (platform scope): this superadmin dashboard aggregates
    // ACROSS stores that may live in different timezones, so no single store tz
    // is meaningful — UTC is the neutral reference and the day/month boundaries
    // below are deliberately UTC (`Date.UTC` / `setUTCHours`). This is NOT the
    // QUI-487 store day-boundary bug; store-scoped analytics use the store tz via
    // common/utils/store-timezone.util.ts. See docs/architecture/store-timezone.md.
    const now = new Date();
    const currentMonthStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
    );
    const lastMonthStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1),
    );
    const lastMonthEnd = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0),
    );

    const dayOfWeek = now.getUTCDay();
    const startOfWeek = new Date(now);
    startOfWeek.setUTCDate(
      now.getUTCDate() - (dayOfWeek === 0 ? 6 : dayOfWeek - 1),
    );
    startOfWeek.setUTCHours(0, 0, 0, 0);

    const weekDays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const weekRanges = weekDays.map((_, index) => {
      const gte = new Date(startOfWeek);
      gte.setUTCDate(startOfWeek.getUTCDate() + index);
      gte.setUTCHours(0, 0, 0, 0);
      const lt = new Date(gte);
      lt.setUTCDate(gte.getUTCDate() + 1);
      return { gte, lt };
    });
    const trendRanges = this.monthlyTrendRanges(now);
    const thisMonth: CreatedRange = { gte: currentMonthStart };
    const lastMonth: CreatedRange = { gte: lastMonthStart, lte: lastMonthEnd };

    // QUI-1396 — cada tabla se recorre UNA vez y de ahí salen todos los
    // periodos; antes era una consulta por tabla y por periodo.
    const periods = [thisMonth, lastMonth, ...weekRanges, ...trendRanges];
    const perPeriod = (column: Prisma.Sql) =>
      Prisma.join(
        periods.map((range) => countInRange(range, column)),
        ', ',
      );
    const created = Prisma.sql`created_at`;
    const inState = (...states: string[]) =>
      Prisma.sql`state::text IN (${Prisma.join(states)})`;

    const [
      [organizations],
      [users],
      [stores],
      [subscriptions],
      [invoices],

      topOrganizationsData,

      recentOrganizations,
      recentUsers,
      recentStores,

      cancelledThisMonth,
      expiredThisMonth,
      activeAtMonthStart,

      recentSubscriptionEvents,
      recentPayments,
    ] = await Promise.all([
      this.prisma.$queryRaw<PeriodCounts[]>(Prisma.sql`
        SELECT COUNT(*)::int AS total, ARRAY[${perPeriod(created)}] AS periods
        FROM organizations`),
      // "Usuarios" = usuarios de Vendix; nunca clientes finales de las tiendas.
      this.prisma.$queryRaw<PeriodCounts[]>(Prisma.sql`
        SELECT COUNT(*)::int AS total, ARRAY[${perPeriod(created)}] AS periods
        FROM users u WHERE ${vendixUserSql('u.id')}`),
      this.prisma.$queryRaw<Array<PeriodCounts & { active: number }>>(Prisma.sql`
        SELECT COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE is_active)::int AS active,
               ARRAY[${perPeriod(created)}] AS periods
        FROM stores`),
      this.prisma.$queryRaw<SubscriptionTotals[]>(Prisma.sql`
        SELECT COUNT(*)::int AS total,
               ARRAY[${perPeriod(created)}] AS periods,
               COUNT(*) FILTER (WHERE ${inState('active', 'trial')})::int AS active,
               COUNT(*) FILTER (WHERE ${inState('grace_soft', 'grace_hard')})::int AS grace,
               COUNT(*) FILTER (WHERE ${inState('suspended', 'blocked')})::int AS suspended,
               SUM(effective_price) FILTER (WHERE ${inState('active', 'trial', 'grace_soft')}) AS mrr
        FROM store_subscriptions`),
      this.prisma.$queryRaw<InvoiceTotals[]>(Prisma.sql`
        SELECT COUNT(*) FILTER (WHERE ${inState('issued')})::int AS pending,
               COUNT(*) FILTER (WHERE ${inState('overdue')})::int AS overdue,
               ARRAY[${Prisma.join(
                 periods.map(
                   (range) =>
                     Prisma.sql`SUM(total) FILTER (WHERE ${inState('paid')} AND ${inRange(range, created)})`,
                 ),
                 ', ',
               )}]::text[] AS revenue
        FROM subscription_invoices`),

      this.prisma.organizations.findMany({
        include: {
          _count: {
            select: { stores: true, users: { where: vendixUserWhere() } },
          },
        },
        orderBy: { stores: { _count: 'desc' } },
        take: 5,
      }),

      this.prisma.organizations.findMany({
        orderBy: { created_at: 'desc' },
        take: 2,
        select: { id: true, name: true, created_at: true },
      }),
      this.prisma.users.findMany({
        where: withVendixUser(),
        orderBy: { created_at: 'desc' },
        take: 2,
        select: {
          id: true,
          first_name: true,
          last_name: true,
          email: true,
          created_at: true,
        },
      }),
      this.prisma.stores.findMany({
        orderBy: { created_at: 'desc' },
        take: 2,
        select: { id: true, name: true, created_at: true },
      }),

      this.prisma.store_subscriptions.count({
        where: {
          ...PAID_SUBSCRIPTION_WHERE,
          state: 'cancelled',
          updated_at: { gte: currentMonthStart },
        },
      }),
      this.prisma.store_subscriptions.count({
        where: {
          ...PAID_SUBSCRIPTION_WHERE,
          state: 'expired',
          updated_at: { gte: currentMonthStart },
        },
      }),
      this.prisma.store_subscriptions.count({
        where: {
          ...PAID_SUBSCRIPTION_WHERE,
          state: { in: ['active', 'trial', 'grace_soft', 'grace_hard'] },
          created_at: { lt: currentMonthStart },
        },
      }),

      this.prisma.subscription_events.findMany({
        where: {
          type: {
            in: [
              'created',
              'activated',
              'payment_succeeded',
              'state_transition',
            ],
          },
          created_at: { gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
        },
        orderBy: { created_at: 'desc' },
        take: 3,
        include: {
          store_subscription: {
            include: {
              store: {
                select: { name: true, organization_id: true },
              },
            },
          },
        },
      }),
      this.prisma.subscription_payments.findMany({
        where: {
          state: 'succeeded',
          paid_at: { gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
        },
        orderBy: { paid_at: 'desc' },
        take: 3,
        include: {
          invoice: {
            include: {
              store_subscription: {
                include: {
                  store: {
                    select: { name: true },
                  },
                },
              },
            },
          },
        },
      }),
    ]);

    // Posiciones de `periods`: mes actual, mes anterior, semana y tendencia.
    const WEEK_AT = 2;
    const TREND_AT = WEEK_AT + weekRanges.length;
    const totalOrganizations = organizations.total;
    const totalUsers = users.total;
    const activeStores = stores.active;
    const totalSubscriptions = subscriptions.total;
    const activeSubscriptions = subscriptions.active;
    const pendingInvoices = invoices.pending;
    const overdueInvoices = invoices.overdue;

    const calculateGrowth = (current: number, lastMonth: number): number => {
      if (lastMonth === 0) return current > 0 ? 100 : 0;
      return Math.round(((current - lastMonth) / lastMonth) * 100);
    };

    const organizationGrowth = calculateGrowth(
      organizations.periods[0],
      organizations.periods[1],
    );
    const userGrowth = calculateGrowth(users.periods[0], users.periods[1]);
    const storeGrowth = calculateGrowth(stores.periods[0], stores.periods[1]);
    const platformGrowth = Math.round(
      (organizationGrowth + userGrowth + storeGrowth) / 3,
    );

    const currentMonthRevenue = Number(invoices.revenue[0] || 0);
    const lastMonthRevenue = Number(invoices.revenue[1] || 0);
    const revenueGrowth = calculateGrowth(
      currentMonthRevenue,
      lastMonthRevenue,
    );

    const mrr = Number(subscriptions.mrr ?? 0);

    const graceSubscriptions = subscriptions.grace;
    const suspendedSubscriptions = subscriptions.suspended;

    // Paid subscriptions only (OPS-37), same definition as the metrics page.
    const churnRate =
      activeAtMonthStart > 0
        ? Math.round(
            ((cancelledThisMonth + expiredThisMonth) / activeAtMonthStart) *
              10000,
          ) / 100
        : 0;

    const weeklyData = weekDays.map((day, index) => ({
      week: day,
      organizations: organizations.periods[WEEK_AT + index],
      users: users.periods[WEEK_AT + index],
      stores: stores.periods[WEEK_AT + index],
    }));

    const monthlyTrend = trendRanges.map(({ month }, index) => ({
      month,
      revenue: Number(invoices.revenue[TREND_AT + index] || 0),
      newOrganizations: organizations.periods[TREND_AT + index],
      newUsers: users.periods[TREND_AT + index],
      newStores: stores.periods[TREND_AT + index],
      newSubscriptions: subscriptions.periods[TREND_AT + index],
    }));

    const recentActivities = [
      ...recentOrganizations.map((org: any) => ({
        id: `org-${org.id}`,
        type: 'organization',
        action: 'create',
        description: 'Nueva organización creada',
        timestamp: org.created_at,
        entityName: org.name,
      })),
      ...recentUsers.map((user: any) => ({
        id: `user-${user.id}`,
        type: 'user',
        action: 'register',
        description: 'Nuevo usuario registrado',
        timestamp: user.created_at,
        entityName: `${user.first_name} ${user.last_name}`.trim() || user.email,
      })),
      ...recentStores.map((store: any) => ({
        id: `store-${store.id}`,
        type: 'store',
        action: 'create',
        description: 'Nueva tienda abierta',
        timestamp: store.created_at,
        entityName: store.name,
      })),
      ...recentSubscriptionEvents.map((evt: any) => ({
        id: `sub-evt-${evt.id}`,
        type: 'subscription',
        action: evt.type,
        description: this.getSubscriptionEventDescription(evt.type),
        timestamp: evt.created_at,
        entityName: evt.store_subscription?.store?.name || 'Tienda',
      })),
      ...recentPayments.map((pay: any) => ({
        id: `pay-${pay.id}`,
        type: 'payment',
        action: 'payment_succeeded',
        description: 'Pago de suscripción recibido',
        timestamp: pay.paid_at,
        entityName: pay.invoice?.store_subscription?.store?.name || 'Tienda',
      })),
    ]
      .sort(
        (a, b) =>
          new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
      )
      .slice(0, 8);

    const topIds = topOrganizationsData.map((org) => org.id);
    const topRows =
      topIds.length > 0
        ? await this.prisma.$queryRaw<TopOrganizationRow[]>(Prisma.sql`
            SELECT o.id,
                   (SELECT ${countInRange(thisMonth, Prisma.sql`s.created_at`)}
                      FROM stores s WHERE s.organization_id = o.id) AS stores_this_month,
                   (SELECT ${countInRange(lastMonth, Prisma.sql`s.created_at`)}
                      FROM stores s WHERE s.organization_id = o.id) AS stores_last_month,
                   (SELECT SUM(i.total)
                      FROM subscription_invoices i
                      JOIN stores s ON s.id = i.store_id
                     WHERE s.organization_id = o.id
                       AND i.state::text = 'paid'
                       AND ${inRange(thisMonth, Prisma.sql`i.created_at`)}) AS revenue,
                   (SELECT ss.state::text
                      FROM store_subscriptions ss
                      JOIN stores s ON s.id = ss.store_id
                     WHERE s.organization_id = o.id
                     ORDER BY ss.updated_at DESC
                     LIMIT 1) AS subscription_state
            FROM organizations o
            WHERE o.id IN (${Prisma.join(topIds)})`)
        : [];
    const topById = new Map(topRows.map((row) => [row.id, row]));
    const topOrganizations = topOrganizationsData.map((org) => {
      const row = topById.get(org.id);
      return {
        id: String(org.id),
        name: org.name,
        stores: org._count.stores,
        users: org._count.users,
        revenue: Number(row?.revenue || 0),
        growth: calculateGrowth(
          row?.stores_this_month ?? 0,
          row?.stores_last_month ?? 0,
        ),
        isPartner: org.is_partner || false,
        subscriptionState: row?.subscription_state ?? null,
      };
    });

    return {
      totalOrganizations,
      totalUsers,
      activeStores,
      platformGrowth,
      organizationGrowth,
      userGrowth,
      storeGrowth,

      currentMonthRevenue,
      lastMonthRevenue,
      revenueGrowth,
      mrr,

      totalSubscriptions,
      activeSubscriptions,
      graceSubscriptions,
      suspendedSubscriptions,
      pendingInvoices,
      overdueInvoices,
      churnRate,

      weeklyData,
      monthlyTrend,
      recentActivities,
      topOrganizations,
    };
  }

  /** Los últimos seis meses, del más viejo al actual. */
  private monthlyTrendRanges(now: Date) {
    return [5, 4, 3, 2, 1, 0].map((back) => {
      const year = now.getUTCFullYear();
      const month = now.getUTCMonth() - back;
      const gte = new Date(Date.UTC(year, month, 1));
      return {
        month: gte.toLocaleString('en-US', { month: 'short' }),
        gte,
        lte: new Date(Date.UTC(year, month + 1, 0, 23, 59, 59)),
      };
    });
  }

  private getSubscriptionEventDescription(type: string): string {
    const descriptions: Record<string, string> = {
      created: 'Nueva suscripción creada',
      activated: 'Suscripción activada',
      payment_succeeded: 'Pago de suscripción exitoso',
      state_transition: 'Cambio de estado de suscripción',
      plan_changed: 'Cambio de plan',
      renewed: 'Suscripción renovada',
      trial_started: 'Trial iniciado',
      cancelled: 'Suscripción cancelada',
    };
    return descriptions[type] || 'Evento de suscripción';
  }
}
