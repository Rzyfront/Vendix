import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { OrganizationPrismaService } from '../../../prisma/services/organization-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  UpdateOrganizationDto,
  OrganizationDashboardDto,
  UpgradeAccountTypeDto,
  OrganizationAccountType,
  UpdateOperatingScopeDto,
  OrganizationOperatingScope,
} from './dto';
import {
  COMPLETED_SALE_STATES,
  OPERATING_REVENUE_SQL,
  sqlStateList,
  lineCogsSql,
} from '../../store/analytics/analytics-metrics.contract';

/** Venta consumada, derivada del contrato (nunca `'finished'` a mano). */
const SALE_STATES_SQL = sqlStateList(COMPLETED_SALE_STATES);
import {
  resolveOrganizationTimezone,
  localBucketSql,
  localCivil,
  zonedWallClockToUtc,
} from '@common/utils/store-timezone.util';
import { S3Service } from '@common/services/s3.service';
import { assertNotPlatformOrganizationScopeChange } from '@common/services/platform-org-scope.guard';
import { DefaultPanelUIService } from '../../../common/services/default-panel-ui.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { OrgLocationsService } from '../inventory/locations/org-locations.service';
import { StoresDashboardService } from '../stores/stores-dashboard.service';
import { DatePreset } from '../../store/analytics/dto/analytics-query.dto';

// Aggregated org dashboard tolerates 1-2 min of staleness → short TTL (ms).
const ORGANIZATION_STATS_CACHE_TTL_MS = 120_000;

@Injectable()
export class OrganizationsService {
  private readonly logger = new Logger(OrganizationsService.name);

  constructor(
    private prisma: OrganizationPrismaService,
    private globalPrisma: GlobalPrismaService,
    private s3Service: S3Service,
    private defaultPanelUIService: DefaultPanelUIService,
    private orgLocationsService: OrgLocationsService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    private readonly storesDashboardService: StoresDashboardService,
  ) {}

  async getProfile() {
    // Obtener organization_id del contexto del usuario
    const context = RequestContextService.getContext();

    if (!context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }

    const organization = await this.prisma.organizations.findUnique({
      where: { id: context.organization_id },
      include: {
        addresses: { where: { is_primary: true } },
      },
    });

    if (!organization) {
      throw new VendixHttpException(ErrorCodes.ORG_FIND_001);
    }

    return {
      ...organization,
      logo_url: await this.s3Service.signUrl((organization as any).logo_url),
    };
  }

  async updateProfile(updateOrganizationDto: UpdateOrganizationDto) {
    // Obtener organization_id del contexto del usuario
    const context = RequestContextService.getContext();

    if (!context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }

    const updated = await this.prisma.organizations.update({
      where: { id: context.organization_id },
      data: { ...updateOrganizationDto, updated_at: new Date() },
      include: {
        addresses: { where: { is_primary: true } },
      },
    });

    return {
      ...updated,
      logo_url: await this.s3Service.signUrl((updated as any).logo_url),
    };
  }

  async getDashboard(query: OrganizationDashboardDto) {
    const { store_id } = query;

    // Obtener organization_id del contexto del usuario
    const context = RequestContextService.getContext();

    if (!context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }

    const org_id = context.organization_id;

    // Dates setup
    const now = new Date();
    const today_start = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    );
    const current_month_start = new Date(now.getFullYear(), now.getMonth(), 1);

    // Usar el store_id opcional para filtrar por tienda específica
    const store_filter = store_id ? { store_id: Number(store_id) } : {};

    const [
      // 1. Total Stores & New this month
      total_stores,
      new_stores_this_month,

      // 2. Active Users
      active_users,

      // 3. Monthly Orders & Orders today
      monthly_orders,
      orders_today,

      // 4. Profit (current month vs last month)
      profit,
    ] = await Promise.all([
      // Total Stores
      this.prisma.stores.count({
        where: { organization_id: org_id, is_active: true },
      }),

      // New stores this month
      this.prisma.stores.count({
        where: {
          organization_id: org_id,
          is_active: true,
          created_at: { gte: current_month_start },
        },
      }),

      // Active Users
      this.prisma.users.count({
        where: {
          organization_id: org_id,
          state: 'active',
        },
      }),

      // Monthly Orders
      this.prisma.orders.count({
        where: {
          stores: {
            organization_id: org_id,
            ...(store_id && { id: Number(store_id) }),
          },
          created_at: { gte: current_month_start },
          state: { in: [...COMPLETED_SALE_STATES] as any },
        },
      }),

      // Orders today
      this.prisma.orders.count({
        where: {
          stores: {
            organization_id: org_id,
            ...(store_id && { id: Number(store_id) }),
          },
          created_at: { gte: today_start },
          state: { in: [...COMPLETED_SALE_STATES] as any },
        },
      }),

      // 4. Ganancia del mes vs mes anterior (QUI-1034): misma definición
      // que Mis Tiendas (estado de resultados en caja por tienda).
      this.getCashProfitComparison(store_id ? Number(store_id) : undefined),
    ]);

    const current_rev = profit.current;
    const revenue_diff = profit.current - profit.previous;

    return {
      organization_id: org_id,
      store_filter: store_id,
      stats: {
        total_stores: {
          value: total_stores,
          sub_value: new_stores_this_month,
          sub_label: 'new this month',
        },
        active_users: {
          value: active_users,
          sub_value: null,
          sub_label: 'active users',
        },
        monthly_orders: {
          value: monthly_orders,
          sub_value: orders_today,
          sub_label: 'orders today',
        },
        revenue: {
          value: current_rev,
          sub_value: revenue_diff,
          sub_label: 'vs last month',
        },
      },
    };
  }

  async getConfig() {
    const context = RequestContextService.getContext();

    if (!context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }

    const [organization, settings, stores_count] = await Promise.all([
      this.prisma.organizations.findUnique({
        where: { id: context.organization_id },
        select: {
          id: true,
          name: true,
          account_type: true,
          operating_scope: true,
        },
      }),
      this.prisma.organization_settings.findFirst({
        select: { settings: true },
      }),
      this.prisma.stores.count({ where: { is_active: true } }),
    ]);

    if (!organization) {
      throw new VendixHttpException(ErrorCodes.ORG_FIND_001);
    }

    return {
      organization: {
        ...organization,
        stores_count,
      },
      settings: settings?.settings ?? {},
    };
  }

  async updateOperatingScope(dto: UpdateOperatingScopeDto) {
    const context = RequestContextService.getContext();

    if (!context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }

    const organization = await this.prisma.organizations.findUnique({
      where: { id: context.organization_id },
      select: {
        id: true,
        account_type: true,
        operating_scope: true,
        is_platform: true,
      },
    });

    if (!organization) {
      throw new VendixHttpException(ErrorCodes.ORG_FIND_001);
    }

    // La organización plataforma nunca cambia su alcance desde aquí.
    assertNotPlatformOrganizationScopeChange(organization);

    const currentScope =
      organization.operating_scope as OrganizationOperatingScope;
    const nextScope = dto.operating_scope;

    if (currentScope === nextScope) {
      return {
        operating_scope: currentScope,
        changed: false,
      };
    }

    if (
      nextScope === OrganizationOperatingScope.ORGANIZATION &&
      organization.account_type !== OrganizationAccountType.MULTI_STORE_ORG
    ) {
      throw new BadRequestException(
        'El alcance consolidado requiere una organización multi-tienda.',
      );
    }

    if (
      currentScope === OrganizationOperatingScope.ORGANIZATION &&
      nextScope === OrganizationOperatingScope.STORE
    ) {
      throw new BadRequestException(
        'Cambiar de organización consolidada a operación por tienda requiere revisión manual para evitar separar datos ya consolidados.',
      );
    }

    const activeStores = await this.prisma.stores.count({
      where: { is_active: true },
    });

    if (activeStores === 0) {
      throw new BadRequestException(
        'La organización necesita al menos una tienda activa para cambiar el alcance operativo.',
      );
    }

    const updated = await this.prisma.organizations.update({
      where: { id: organization.id },
      data: {
        operating_scope: nextScope as any,
        updated_at: new Date(),
      },
      select: {
        id: true,
        account_type: true,
        operating_scope: true,
      },
    });

    // Auto-provision the central warehouse when the org becomes
    // ORGANIZATION-scoped through this lightweight scope-update path.
    // Idempotent — does not duplicate if one already exists.
    if (nextScope === OrganizationOperatingScope.ORGANIZATION) {
      try {
        await this.orgLocationsService.ensureCentralWarehouse(organization.id);
      } catch (err: any) {
        // Non-blocking: scope was updated, the central warehouse can be
        // provisioned manually if this fails. Logged for ops follow-up.
        console.warn(
          `updateOperatingScope: ensureCentralWarehouse failed for org=${organization.id}: ${err?.message ?? err}`,
        );
      }
    }

    return {
      organization: updated,
      previous_scope: currentScope,
      operating_scope: updated.operating_scope,
      changed: true,
    };
  }

  async getOrganizationStats(
    organizationId: number,
    query: OrganizationDashboardDto,
  ) {
    const context = RequestContextService.getContext();

    if (!context?.organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }

    if (context.organization_id !== organizationId) {
      throw new ForbiddenException(
        'No puedes consultar estadísticas de otra organización',
      );
    }

    // Validate organization exists
    const organization = await this.prisma.organizations.findUnique({
      where: { id: organizationId },
    });

    if (!organization) {
      throw new VendixHttpException(ErrorCodes.ORG_FIND_001);
    }

    // Tenant (organization_id) + period key. `period` is the only input that
    // changes the aggregation window; everything else is anchored to "now", so
    // the short TTL bounds staleness. Ownership is validated above, so the key
    // only ever holds the caller's own organization.
    const cacheKey = `organization:stats:${organizationId}:${query.period ?? '_'}`;
    const cached =
      await this.cache.get<
        Awaited<ReturnType<OrganizationsService['computeOrganizationStats']>>
      >(cacheKey);
    if (cached) return cached;

    const result = await this.computeOrganizationStats(organizationId, query);
    await this.cache.set(cacheKey, result, ORGANIZATION_STATS_CACHE_TTL_MS);
    return result;
  }

  private async computeOrganizationStats(
    organizationId: number,
    query: OrganizationDashboardDto,
  ) {
    const { period } = query;
    const org_id = organizationId;

    // Dates setup
    // Business-day boundaries anchored to the organization's timezone (not the
    // server clock). A sale at 23:00 local must count in the local calendar
    // day/month — same day-boundary contract as store analytics (QUI-487).
    const tz = await resolveOrganizationTimezone(
      this.prisma.withoutScope() as any,
      org_id,
    );
    // Local-tz wall-clock of `o.created_at` for monthly bucketing.
    const createdAtLocal = localBucketSql('o.created_at', tz);
    const now = new Date();
    const localNow = localCivil(now, tz); // { year, month (1-12), day, ... }

    // First instant (UTC) of the local calendar month `offset` months from the
    // current local month. UTC arithmetic only rolls the year/month fields.
    const localMonthStart = (offset: number): Date => {
      const roll = new Date(
        Date.UTC(localNow.year, localNow.month - 1 + offset, 1),
      );
      return zonedWallClockToUtc(
        roll.getUTCFullYear(),
        roll.getUTCMonth() + 1,
        1,
        0,
        0,
        0,
        0,
        tz,
      );
    };

    const today_start = zonedWallClockToUtc(
      localNow.year,
      localNow.month,
      localNow.day,
      0,
      0,
      0,
      0,
      tz,
    );
    const current_month_start = localMonthStart(0);

    // Calculate period dates for profit trend
    const monthsMap: Record<string, number> = { '6m': 6, '1y': 12, all: 24 };
    const monthsToFetch = period && monthsMap[period] ? monthsMap[period] : 6;
    const trend_start_date = localMonthStart(-(monthsToFetch - 1));

    const [
      // 1. Total Stores & New this month
      total_stores,
      new_stores_this_month,

      // 2. Active Users (online now - using last_seen)
      active_users,
      online_users,

      // 3. Monthly Orders & Orders today
      monthly_orders,
      orders_today,

      // 4. Profit (current month vs last month)
      profit,

      // 5. Profit Trend
      profit_trend_raw,

      // 6. Store Distribution (by type/sales_channel)
      store_distribution_raw,
    ] = await Promise.all([
      // Total Stores
      this.prisma.stores.count({
        where: { organization_id: org_id, is_active: true },
      }),

      // New stores this month
      this.prisma.stores.count({
        where: {
          organization_id: org_id,
          is_active: true,
          created_at: { gte: current_month_start },
        },
      }),

      // Active Users
      this.prisma.users.count({
        where: {
          organization_id: org_id,
          state: 'active',
        },
      }),

      // Online Users (count active sessions in last 15 minutes)
      // Note: using user_sessions for more accurate online status
      this.globalPrisma.user_sessions.count({
        where: {
          users: {
            organization_id: org_id,
            state: 'active',
          },
          expires_at: { gt: new Date() },
          created_at: { gte: new Date(Date.now() - 15 * 60 * 1000) },
        },
      }),

      // Monthly Orders
      this.prisma.orders.count({
        where: {
          stores: { organization_id: org_id },
          created_at: { gte: current_month_start },
          state: { in: [...COMPLETED_SALE_STATES] as any },
        },
      }),

      // Orders today
      this.prisma.orders.count({
        where: {
          stores: { organization_id: org_id },
          created_at: { gte: today_start },
          state: { in: [...COMPLETED_SALE_STATES] as any },
        },
      }),

      // Ganancia del mes vs mes anterior (QUI-1034): el mismo resumen en caja
      // que Mis Tiendas, nunca una fórmula paralela sobre órdenes.
      this.getCashProfitComparison(),

      // Profit Trend - monthly aggregates
      (this.prisma.withoutScope() as any).$queryRaw<
        Array<{
          month: number;
          year: number;
          revenue: bigint;
          costs: bigint;
        }>
      >`
        WITH monthly_orders AS (
          SELECT
            EXTRACT(MONTH FROM ${createdAtLocal})::int as month,
            EXTRACT(YEAR FROM ${createdAtLocal})::int as year,
            -- Ingreso operativo del contrato: subtotal − descuentos + base del
            -- envío, sin IVA/INC de líneas ni el impuesto del envío.
            COALESCE(SUM(${OPERATING_REVENUE_SQL}), 0) as revenue
          FROM orders o
          INNER JOIN stores s ON s.id = o.store_id
          WHERE s.organization_id = ${org_id}
            AND o.state IN (${SALE_STATES_SQL})
            AND o.created_at >= ${trend_start_date}
          GROUP BY EXTRACT(MONTH FROM ${createdAtLocal}), EXTRACT(YEAR FROM ${createdAtLocal})
        ),
        monthly_costs AS (
          SELECT
            EXTRACT(MONTH FROM ${createdAtLocal})::int as month,
            EXTRACT(YEAR FROM ${createdAtLocal})::int as year,
            COALESCE(SUM(${lineCogsSql()}), 0) as costs
          FROM order_items oi
          INNER JOIN orders o ON oi.order_id = o.id
          INNER JOIN stores s ON s.id = o.store_id
          WHERE s.organization_id = ${org_id}
            AND o.state IN (${SALE_STATES_SQL})
            AND o.created_at >= ${trend_start_date}
          GROUP BY EXTRACT(MONTH FROM ${createdAtLocal}), EXTRACT(YEAR FROM ${createdAtLocal})
        )
        SELECT
          mo.month,
          mo.year,
          mo.revenue,
          COALESCE(mc.costs, 0) as costs
        FROM monthly_orders mo
        LEFT JOIN monthly_costs mc ON mo.month = mc.month AND mo.year = mc.year
        ORDER BY mo.year, mo.month
      `,

      // Store Distribution by store type (online vs physical)
      (this.prisma.withoutScope() as any).$queryRaw<
        Array<{ type: string; revenue: bigint }>
      >`
        SELECT
          s.store_type as type,
          -- Ingreso operativo del contrato (sin IVA/INC ni impuesto del envío).
          COALESCE(SUM(${OPERATING_REVENUE_SQL}), 0) as revenue
        FROM stores s
        LEFT JOIN orders o ON o.store_id = s.id AND o.state IN (${SALE_STATES_SQL})
          AND o.created_at >= ${current_month_start}
        WHERE s.organization_id = ${org_id} AND s.is_active = true
        GROUP BY s.store_type
      `,
    ]);

    const current_rev = profit.current;
    const revenue_diff = profit.current - profit.previous;

    // Format profit trend
    const monthNames = [
      'Ene',
      'Feb',
      'Mar',
      'Abr',
      'May',
      'Jun',
      'Jul',
      'Ago',
      'Sep',
      'Oct',
      'Nov',
      'Dic',
    ];
    const profit_trend = (profit_trend_raw || []).map((item: any) => ({
      month: monthNames[item.month - 1] || 'Mes',
      year: item.year,
      amount: Number(item.revenue) - Number(item.costs),
      revenue: Number(item.revenue),
      costs: Number(item.costs),
    }));

    // Format store distribution - group by online vs offline
    const typeMapping: Record<string, string> = {
      online: 'online',
      hybrid: 'online',
      physical: 'offline',
      popup: 'offline',
      kiosko: 'offline',
    };

    const distributionMap = new Map<string, number>();
    (store_distribution_raw || []).forEach((item: any) => {
      const groupedType = typeMapping[item.type] || item.type;
      const currentRevenue = distributionMap.get(groupedType) || 0;
      distributionMap.set(groupedType, currentRevenue + Number(item.revenue));
    });

    const store_distribution = Array.from(distributionMap.entries()).map(
      ([type, revenue]) => ({
        type,
        count: 0,
        revenue,
      }),
    );

    return {
      organization_id: org_id,
      stats: {
        total_stores: {
          value: total_stores,
          sub_value: new_stores_this_month,
          sub_label: 'new this month',
        },
        active_users: {
          value: active_users,
          sub_value: online_users,
          sub_label: 'online now',
        },
        monthly_orders: {
          value: monthly_orders,
          sub_value: orders_today,
          sub_label: 'orders today',
        },
        // `revenue` conserva el nombre por compatibilidad (web y mobile), pero
        // es la GANANCIA del mes: `cash.net_profit` del estado de resultados en
        // caja, la misma cifra de Mis Tiendas → Ganancias (QUI-945/QUI-1034).
        revenue: {
          value: current_rev,
          sub_value: revenue_diff,
          sub_label: 'vs last month',
          basis: 'cash',
        },
      },
      // Tiendas que no se pudieron incluir en la Ganancia (QUI-987).
      failed_stores: profit.failed_stores,
      // Tendencia de VENTAS finalizadas por fecha del pedido (ingreso operativo
      // − costo de lo vendido = margen bruto). No es la Ganancia de la tarjeta.
      profit_trend,
      store_distribution,
    };
  }

  /**
   * QUI-1034 — Ganancia de la organización: UNA sola definición.
   *
   * Es `cash.net_profit` del estado de resultados en caja (ingreso cobrado sin
   * IVA − reembolsos netos − costo de lo vendido), sumado tienda por tienda por
   * `StoresDashboardService`, el mismo servicio de Mis Tiendas → Ganancias.
   * Antes el panel calculaba `revenue − cogs − transporte` sobre órdenes
   * completadas y no cuadraba con Mis Tiendas.
   *
   * Mes en curso (a la fecha) contra el mes anterior completo, en la zona
   * horaria de cada tienda.
   */
  private async getCashProfitComparison(storeId?: number): Promise<{
    current: number;
    previous: number;
    failed_stores: Array<{ id: number; name: string }>;
  }> {
    const options = storeId ? { storeId } : {};
    const [currentResult, previousResult] = await Promise.allSettled([
      this.storesDashboardService.getProfitLossSummary(
        { date_preset: DatePreset.THIS_MONTH },
        options,
      ),
      this.storesDashboardService.getProfitLossSummary(
        { date_preset: DatePreset.LAST_MONTH },
        options,
      ),
    ]);

    const failedById = new Map<number, { id: number; name: string }>();
    const recordFailed = (stores: Array<{ id: number; name: string }>) => {
      for (const store of stores) {
        if (!failedById.has(store.id)) {
          failedById.set(store.id, { id: store.id, name: store.name });
        }
      }
    };

    // StoresDashboardService lanza si fallan TODAS las tiendas (comportamiento
    // de Mis Tiendas → Ganancias). En el Panel Principal degradamos solo la
    // tarjeta a 0 + aviso de failed_stores para no tumbar el resto del panel.
    const rejected =
      currentResult.status === 'rejected'
        ? currentResult
        : previousResult.status === 'rejected'
          ? previousResult
          : null;

    if (rejected) {
      const reason: unknown = rejected.reason;
      this.logger.warn(
        `Cash profit comparison failed for all stores ` +
          `(current=${currentResult.status}, previous=${previousResult.status}): ` +
          `${(reason as Error)?.message ?? String(reason)}`,
      );
      const activeStores = await this.prisma.stores.findMany({
        where: {
          is_active: true,
          ...(storeId ? { id: storeId } : {}),
        },
        select: { id: true, name: true },
        orderBy: { id: 'asc' },
      });
      recordFailed(activeStores);
    }

    if (currentResult.status === 'fulfilled') {
      recordFailed(currentResult.value.failed_stores ?? []);
    }
    if (previousResult.status === 'fulfilled') {
      recordFailed(previousResult.value.failed_stores ?? []);
    }

    return {
      current:
        currentResult.status === 'fulfilled'
          ? Number(currentResult.value.cash.net_profit) || 0
          : 0,
      previous:
        previousResult.status === 'fulfilled'
          ? Number(previousResult.value.cash.net_profit) || 0
          : 0,
      failed_stores: Array.from(failedById.values()),
    };
  }

  /**
   * Upgrade organization account type from SINGLE_STORE to MULTI_STORE_ORG
   * Only owners can perform this action
   */
  async upgradeAccountType(dto: UpgradeAccountTypeDto) {
    const context = RequestContextService.getContext();

    if (!context?.organization_id || !context?.user_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }

    // Get user with roles to validate owner status
    const user = await this.globalPrisma.users.findUnique({
      where: { id: context.user_id },
      include: {
        user_roles: {
          include: {
            roles: true,
          },
        },
        organizations: true,
      },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.ORG_USER_001);
    }

    // Validate that user is owner
    const isOwner = user.user_roles?.some((ur) => ur.roles?.name === 'owner');
    if (!isOwner) {
      throw new VendixHttpException(ErrorCodes.ORG_PERM_001);
    }

    // La organización plataforma nunca cambia su tipo de cuenta desde aquí.
    assertNotPlatformOrganizationScopeChange(user.organizations);

    // Validate that organization is not already MULTI_STORE_ORG
    if (user.organizations?.account_type === 'MULTI_STORE_ORG') {
      throw new BadRequestException(
        'Tu cuenta ya es una organización multi-tienda.',
      );
    }

    // Update account_type to MULTI_STORE_ORG
    const org = await this.prisma.organizations.update({
      where: { id: context.organization_id },
      data: {
        account_type: 'MULTI_STORE_ORG',
        operating_scope: 'ORGANIZATION' as any,
        updated_at: new Date(),
      },
    });

    // Auto-provision the organizational central warehouse on the
    // single→multi upgrade path. Idempotent: reactivates if previously
    // deactivated, no-op if already provisioned.
    try {
      await this.orgLocationsService.ensureCentralWarehouse(
        context.organization_id,
      );
    } catch (err: any) {
      // Non-blocking: log and continue so the upgrade succeeds even if
      // the warehouse provisioning fails (admin can create it manually).
      console.warn(
        `upgradeAccountType: ensureCentralWarehouse failed for org=${context.organization_id}: ${err?.message ?? err}`,
      );
    }

    // Get current user_settings
    const userSettings = await this.globalPrisma.user_settings.findUnique({
      where: { user_id: context.user_id },
    });

    if (userSettings) {
      // Generate ORG_ADMIN config using DefaultPanelUIService
      const generatedConfig =
        await this.defaultPanelUIService.generatePanelUI('ORG_ADMIN');
      const orgAdminPanelUi = generatedConfig.panel_ui?.ORG_ADMIN || {};

      const currentConfig = (userSettings.config as any) || {};
      const currentPanelUi = currentConfig.panel_ui || {};

      // Add ORG_ADMIN to panel_ui if not present
      await this.globalPrisma.user_settings.update({
        where: { id: userSettings.id },
        data: {
          config: {
            ...currentConfig,
            panel_ui: {
              ...currentPanelUi,
              ORG_ADMIN: orgAdminPanelUi,
            },
          },
          updated_at: new Date(),
        },
      });
    }

    return {
      account_type: org.account_type,
      message:
        'Tu cuenta ha sido actualizada a organización multi-tienda. Ahora puedes cambiar al entorno de organización.',
    };
  }
}
