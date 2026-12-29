import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  STORE_SETTINGS_UPDATED_EVENT,
  StoreSettingsUpdatedEvent,
} from '../../../common/constants/store-settings-events';
import {
  Injectable,
  Optional,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  CreateStoreDto,
  UpdateOwnStoreDto,
  StoreQueryDto,
  UpdateStoreSettingsDto,
  StoreDashboardDto,
} from './dto';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  assertStoreHasNoAssignedResolution,
  releaseArchivedResolutions,
} from '../invoicing/utils/store-resolution-guard.util';
import { assertStoreTemplatesDeletable, storeTemplatesCleanup } from '../templates/core/store-deletion.util';
import { purgeStoreImportFiles, storeHadImports, storeImportsCleanup } from '../imports/cleanup/import-store-purge';
import { PlatformAlertService } from '@common/platform-alerts/platform-alert.service';
import { Prisma, type stores } from '@prisma/client';
import {
  NOTIFICATION_FLOW_BOUND_SETTING_PATHS,
  keepNotificationFlowSettingsNotSent,
} from '../notifications/flows/notification-flow-catalog';
import slugify from 'slugify';
import { RequestContextService } from '@common/context/request-context.service';
import { S3Service } from '@common/services/s3.service';
import { getDefaultStoreSettings } from '../settings/defaults/default-store-settings';
import {
  isHomePanelSettings,
  suggestHomePanelSettings,
} from '../../../common/access/home-panels';
import { SettingsService } from '../settings/settings.service';
import { SubscriptionTrialService } from '../subscriptions/services/subscription-trial.service';
import { SAFE_USER_SELECT } from '@common/utils/safe-user-select.util';
import { keepStoredPanelOrder } from '@common/utils/panel-order.util';
import { keepStoredPurchasesSettings } from '../accounts-payable/utils/ap-due-date.util';
import { lockStoreSettings } from '@common/utils/store-settings-lock.util';

@Injectable()
export class StoresService {
  constructor(
    private prisma: StorePrismaService,
    private s3Service: S3Service,
    private subscriptionTrialService: SubscriptionTrialService,
    private settingsService: SettingsService,
    // QUI-1196: caches of the store settings (notice flows) drop their copy.
    @Optional() private readonly eventEmitter?: EventEmitter2,
    @Optional() private readonly alerts?: PlatformAlertService,
  ) {}

  async create(createStoreDto: CreateStoreDto) {
    // Obtener organization_id del contexto
    const organization_id = RequestContextService.getOrganizationId();

    if (!organization_id) {
      throw new BadRequestException('Organization context is required');
    }

    const slug = slugify(createStoreDto.name, { lower: true, strict: true });
    const existingStore = await this.prisma.stores.findFirst({
      where: {
        slug,
        organization_id: organization_id,
      },
    });
    if (existingStore) {
      throw new ConflictException(
        'Store slug already exists in this organization',
      );
    }

    // Extract settings and organization_id from DTO and remove from main store data
    const { settings, organization_id: _, ...storeData } = createStoreDto;

    const store = await this.prisma.stores.create({
      data: {
        ...storeData,
        slug,
        updated_at: new Date(),
        organizations: {
          connect: { id: organization_id },
        },
      },
      include: {
        organizations: { select: { id: true, name: true, slug: true } },
        addresses: true,
        store_settings: true,
        _count: { select: { products: true, orders: true, store_users: true } },
      },
    });

    // Always create store_settings with defaults or provided settings
    const baseSettings = (
      settings && Object.keys(settings).length > 0
        ? settings
        : getDefaultStoreSettings()
    ) as Record<string, any>;
    // QUI-967 — a new store opens on the panel suggested for its industries
    // unless the payload already chose a valid one (free-form payload).
    const settingsToCreate = {
      ...baseSettings,
      home_panel: isHomePanelSettings(baseSettings.home_panel)
        ? baseSettings.home_panel
        : suggestHomePanelSettings(
          baseSettings.general?.industries ?? storeData.industries,
        ),
    };

    await this.prisma.store_settings.create({
      data: {
        store_id: store.id,
        settings: settingsToCreate,
      },
    });

    // Idempotent safety net — guarantees a settings row exists for the new
    // store even if any custom `settings` payload above failed to populate
    // the row, and stamps current schema version via defaults.
    await this.settingsService.ensureDefaults(store.id);

    // Refetch to include settings
    const refetched = await this.prisma.stores.findUnique({
      where: { id: store.id },
      include: {
        organizations: { select: { id: true, name: true, slug: true } },
        addresses: true,
        store_settings: true,
        _count: {
          select: { products: true, orders: true, store_users: true },
        },
      },
    });

    // Create default location automatically
    await this.createDefaultLocationForStore(refetched, organization_id);

    // Create trial subscription for the store (no-op if org already consumed
    // its one-shot trial or no default plan is configured).
    await this.subscriptionTrialService.createTrialForStore(
      store.id,
      organization_id,
    );

    return {
      ...refetched,
      logo_url: await this.s3Service.signUrl((refetched as any)?.logo_url),
    };
  }

  private async createDefaultLocationForStore(
    store: any,
    organization_id: number,
  ) {
    try {
      const address =
        store.addresses && store.addresses.length > 0
          ? store.addresses[0]
          : null;

      await this.prisma.inventory_locations.create({
        data: {
          name: store.name,
          code: `STORE-${store.slug}`,
          type: 'store',
          is_active: true,
          organization_id,
          store_id: store.id,
          address_id: address?.id || null,
        },
      });
    } catch (error) {
      console.error('Failed to create default location for store:', error);
      // Fallback: don't fail store creation if location creation fails
    }
  }

  async findAll(query: StoreQueryDto) {
    const {
      page = 1,
      limit = 10,
      search,
      store_type,
      industries,
      is_active,
    } = query;
    const skip = (page - 1) * limit;

    const context = RequestContextService.getContext();
    const organization_id = context?.organization_id;

    const where: Prisma.storesWhereInput = {
      ...(organization_id && !context?.is_super_admin && { organization_id }),
      // Seguridad multi-tienda: sin organización en el contexto, un usuario
      // que no es superadmin solo ve la tienda de su token (o nada), nunca
      // las tiendas de toda la plataforma.
      ...(!organization_id &&
        !context?.is_super_admin && { id: context?.store_id ?? 0 }),
      ...(search && {
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { store_code: { contains: search, mode: 'insensitive' } },
        ],
      }),
      ...(store_type && { store_type }),
      // OR semantics: a store matches if it has at least one of the
      // requested industries. `ArrayMinSize(1)` is enforced at the DTO
      // layer, so we only need a defensive length check here.
      ...(industries?.length && { industries: { hasSome: industries } }),
      ...(is_active !== undefined && { is_active }),
    };

    const [stores, total] = await Promise.all([
      this.prisma.stores.findMany({
        where,
        skip,
        take: limit,
        include: {
          organizations: { select: { id: true, name: true, slug: true } },
          addresses: { where: { is_primary: true } },
          _count: {
            select: { products: true, orders: true, store_users: true },
          },
        },
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.stores.count({ where }),
    ]);

    const signedStores = await Promise.all(
      stores.map(async (store) => ({
        ...store,
        logo_url: await this.s3Service.signUrl((store as any).logo_url, true),
      })),
    );

    return {
      data: signedStores,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * `stores` is not store-scoped in StorePrismaService, so every by-id read or
   * write must be pinned to the store of the request context. Any other id
   * answers "Store not found" (404) before touching the database, so a store
   * user can neither edit nor learn about another tenant's store.
   */
  private assertContextStore(id: number): void {
    const context = RequestContextService.getContext();
    if (context?.is_super_admin) return;
    if (!context?.store_id || context.store_id !== id) {
      throw new NotFoundException('Store not found');
    }
  }

  async findOne(id: number) {
    this.assertContextStore(id);
    const store = await this.prisma.stores.findUnique({
      where: { id },
      include: {
        organizations: true,
        addresses: true,
        store_settings: true,
        store_users: { include: { user: { select: SAFE_USER_SELECT } } },
        _count: {
          select: {
            products: true,
            orders: true,
            categories: true,
            store_users: true,
          },
        },
      },
    });

    if (!store) {
      throw new NotFoundException('Store not found');
    }
    return {
      ...store,
      logo_url: await this.s3Service.signUrl((store as any).logo_url),
    };
  }

  async update(id: number, updateStoreDto: UpdateOwnStoreDto) {
    await this.findOne(id);

    // Extract settings from DTO and remove from main store data
    const { settings, ...storeData } = updateStoreDto;

    // Update store settings if provided
    if (settings) {
      await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await lockStoreSettings(tx, id);
        const current = await tx.store_settings.findUnique({
          where: { store_id: id },
          select: { settings: true },
        });
        // QUI-1392: el orden del panel solo cambia por su propia entrada.
        const next: Record<string, unknown> = { ...settings };
        keepStoredPanelOrder(next, current?.settings);
        // QUI-1453: igual la regla de vencimiento de compras.
        keepStoredPurchasesSettings(next, current?.settings);
        const value = next as Prisma.InputJsonValue;
        await tx.store_settings.upsert({
          where: { store_id: id },
          update: { settings: value },
          create: { store_id: id, settings: value },
        });
      });
      this.emitSettingsUpdated(id);
    }

    const updated = await this.prisma.stores.update({
      where: { id },
      data: { ...storeData, updated_at: new Date() },
      include: { organizations: true, addresses: true, store_settings: true },
    });

    // Sincronizar nombre en dominios y organización si el nombre cambió
    if (storeData.name) {
      try {
        // Actualizar TODOS los dominios de la tienda
        const domains = await this.prisma.domain_settings.findMany({
          where: { store_id: id },
        });

        for (const domain of domains) {
          const config = domain.config || {};
          const branding = config.branding || {};

          await this.prisma.domain_settings.update({
            where: { id: domain.id },
            data: {
              config: {
                ...config,
                branding: {
                  ...branding,
                  name: storeData.name,
                },
              },
            },
          });
        }

        // QUI-1072: the organization keeps its own name; renaming a store
        // must not overwrite organizations.name.
      } catch (error) {
        // No fallar el update de la tienda si falla la sincronización
        console.error('Failed to sync name across entities:', error);
      }
    }

    return {
      ...updated,
      logo_url: await this.s3Service.signUrl((updated as any).logo_url),
    };
  }

  async remove(id: number) {
    await this.findOne(id);
    const activeOrders = await this.prisma.orders.count({
      where: {
        store_id: id,
        state: { in: ['created', 'pending_payment', 'processing', 'shipped'] },
      },
    });
    if (activeOrders > 0) {
      throw new BadRequestException('Cannot delete store with active orders');
    }

    const client = this.prisma.withoutScope();
    // F8 · una resolución vigente asignada bloquea el borrado (FK RESTRICT).
    await assertStoreHasNoAssignedResolution(client, id);
    // D99 · una plantilla privada que congeló un perfil de facturación también.
    await assertStoreTemplatesDeletable(client, id);

    // QUI-1199 · una transacción por lotes: si `stores.delete`
    // falla por otra FK RESTRICT, nada de lo preparado se pierde, y sin el
    // tope de una transacción interactiva (una tienda grande borra como antes).
    const imports = storeImportsCleanup(client, id);
    const batch = [
      // P2-3 · las asignaciones a resoluciones archivadas se sueltan.
      releaseArchivedResolutions(client, id),
      // D99 · sus versiones de plantilla y sus plantillas privadas de impresión.
      ...storeTemplatesCleanup(client, id),
      // D21 · sus importaciones (todas sus FKs son RESTRICT).
      ...imports,
      // Eliminar registros relacionados que podrían causar violación de FK
      client.login_attempts.deleteMany({ where: { store_id: id } }),
      client.stores.delete({ where: { id } }),
    ];
    const deleted = await client.$transaction(batch);
    const store = deleted[deleted.length - 1] as stores;
    // Los archivos, solo cuando la tienda ya no existe: si el borrado falla, siguen.
    if (storeHadImports(imports, batch, deleted)) await purgeStoreImportFiles(this.s3Service, store, this.alerts);
    return store;
  }

  async updateStoreSettings(
    storeId: number,
    settingsDto: UpdateStoreSettingsDto,
  ) {
    await this.findOne(storeId);
    // The request replaces the settings, as before, except the settings a
    // notice flow is bound to (`NOTIFICATION_FLOW_BOUND_SETTING_PATHS`): one
    // the request does not carry keeps what is stored, so a section sent
    // from an older copy does not drop what Notificaciones saved. The row is
    // locked like the notice flows do (`NotificationFlowsService.writeSettings`),
    // so two writers never work over the same stale copy (QUI-1196).
    const saved = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await lockStoreSettings(tx, storeId);
      const current = await tx.store_settings.findUnique({
        where: { store_id: storeId },
        select: { settings: true },
      });
      const sent = (settingsDto.settings ?? {}) as Record<string, unknown>;
      const next: Record<string, unknown> = { ...sent };
      keepNotificationFlowSettingsNotSent(next, current?.settings, sent, NOTIFICATION_FLOW_BOUND_SETTING_PATHS);
      // QUI-1392: el orden del panel solo cambia por su propia entrada.
      keepStoredPanelOrder(next, current?.settings);
      // QUI-1453: igual la regla de vencimiento de compras.
      keepStoredPurchasesSettings(next, current?.settings);
      const settings = next as Prisma.InputJsonValue;
      return tx.store_settings.upsert({
        where: { store_id: storeId },
        update: { settings, updated_at: new Date() },
        create: { store_id: storeId, settings },
      });
    });
    this.emitSettingsUpdated(storeId);
    return saved;
  }

  private emitSettingsUpdated(store_id: number): void {
    this.eventEmitter?.emit(STORE_SETTINGS_UPDATED_EVENT, {
      store_id,
    } satisfies StoreSettingsUpdatedEvent);
  }

  async getDashboardStats() {
    const context = RequestContextService.getContext();
    if (!context?.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    // Single source of truth for "pending dispatch" (ref 2026-06-25).
    // state ∈ {processing, pending_payment} + delivery_type ∉ {direct_delivery, dine_in}.
    // pending_payment cubre el contraentrega (COD): se despacha antes de cobrar.
    // Coincide con orders.service.ts findAll(query.dispatchable) y con el
    // filtro "Por enviar" del frontend.
    const dispatchWhere: Prisma.ordersWhereInput = {
      state: { in: ['processing', 'pending_payment'] },
      // Alineado con orders.service.ts findAll(query.dispatchable) — ref 2026-06-25
      // (plan wizard remisión order-first). Excluye direct_delivery
      // (counter-handover) y dine_in (comer en mesa) — ambos se consumen/entregan
      // en sitio y no generan remisión — e incluye home_delivery, pickup y other.
      // Coincide con el filtro "Por enviar" del frontend.
      delivery_type: { notIn: ['direct_delivery', 'dine_in'] },
      // Bug C — excluir las órdenes totalmente remitidas, igual que
      // orders.service.ts:396. Antes el comentario decía "alineado" pero el
      // filtro faltaba, así que el dashboard contaba como despachables órdenes
      // ya 100% remitidas.
      dispatch_fulfillment: { not: 'full' },
    };

    const [
      recentOrders,
      dispatchPendingOrders,
      dispatchPendingCount,
      refundPendingOrders,
    ] = await Promise.all([
        // Recent orders (last 10) — store_id filter handled by scope
        this.prisma.orders.findMany({
          where: { state: { not: 'cancelled' } },
          select: {
            id: true,
            grand_total: true,
            state: true,
            created_at: true,
            shipping_method_id: true,
            delivery_type: true,
            users: {
              select: { first_name: true, last_name: true, email: true },
            },
            shipping_method: { select: { name: true } },
            payments: { select: { state: true } },
          },
          orderBy: { created_at: 'desc' },
          take: 10,
        }),

        // Pending-dispatch preview (top 5 oldest). The single source of truth
        // (dispatchWhere) is defined alongside the real count below.
        this.prisma.orders.findMany({
          where: dispatchWhere,
          select: {
            id: true,
            grand_total: true,
            created_at: true,
            users: { select: { first_name: true, last_name: true } },
          },
          orderBy: { created_at: 'asc' },
          take: 5,
        }),

        // Real count of pending-dispatch orders (not capped at 5). Single
        // source of truth shared with orders.service.ts findAll(pending_dispatch).
        this.prisma.orders.count({ where: dispatchWhere }),

        // Refunds pendientes (no completados ni cancelados ni fallidos)
        this.prisma.refunds.findMany({
          where: {
            state: {
              in: ['requested', 'pending_approval', 'approved', 'processing'],
            },
          },
          select: {
            id: true,
            amount: true,
            state: true,
            orders: {
              select: { id: true, order_number: true, grand_total: true },
            },
            users: { select: { first_name: true, last_name: true } },
          },
          orderBy: { created_at: 'desc' },
          take: 5,
        }),
      ]);

    // QUI-1396: cuántos artículos tiene cada orden mostrada. Va aparte porque el
    // `_count` de Prisma dentro de la lista agrupa los artículos de todas las
    // tiendas antes de tomar las 10 órdenes.
    const shownOrderIds = [
      ...new Set([...recentOrders, ...dispatchPendingOrders].map((o) => o.id)),
    ];
    const itemCounts = new Map<number, number>();
    if (shownOrderIds.length > 0) {
      const groups = await this.prisma.order_items.groupBy({
        by: ['order_id'],
        where: { order_id: { in: shownOrderIds } },
        _count: { id: true },
      });
      for (const g of groups) itemCounts.set(g.order_id, g._count.id);
    }

    // Format recent orders
    const formattedRecentOrders = recentOrders.map((order) => ({
      id: String(order.id),
      customerName: order.users
        ? `${order.users.first_name || ''} ${order.users.last_name || ''}`.trim() ||
          'Cliente'
        : 'Cliente Anónimo',
      customerEmail: order.users?.email || '',
      amount: Number(order.grand_total || 0),
      status: order.state as
        | 'pending'
        | 'processing'
        | 'shipped'
        | 'delivered'
        | 'cancelled',
      items: itemCounts.get(order.id) ?? 0,
      timestamp: order.created_at,
      hasShipping: !!order.shipping_method_id,
      shippingMethodName: order.shipping_method?.name || null,
      isPaid: order.payments?.some((p) => p.state === 'succeeded') || false,
      deliveryType: order.delivery_type as
        | 'pickup'
        | 'home_delivery'
        | 'direct_delivery',
    }));

    // Format dispatch pending orders
    const formattedDispatchPendingOrders = dispatchPendingOrders.map((o) => ({
      id: String(o.id),
      customerName:
        `${o.users?.first_name || ''} ${o.users?.last_name || ''}`.trim() ||
        'Cliente',
      items: itemCounts.get(o.id) ?? 0,
      amount: Number(o.grand_total || 0),
      createdAt: o.created_at,
    }));

    // Format refund pending orders (from refunds table, not orders)
    const formattedRefundPendingOrders = refundPendingOrders.map((r) => ({
      id: String(r.id),
      orderId: String(r.orders.id),
      orderNumber: r.orders.order_number,
      customerName: r.users
        ? `${r.users.first_name || ''} ${r.users.last_name || ''}`.trim() ||
          'Cliente'
        : 'Cliente',
      amount: Number(r.orders.grand_total || 0),
      refundAmount: Number(r.amount || 0),
      state: r.state,
    }));

    return {
      recentOrders: formattedRecentOrders,
      dispatchPendingOrders: formattedDispatchPendingOrders,
      dispatchPendingCount,
      refundPendingOrders: formattedRefundPendingOrders,
      refundPendingCount: formattedRefundPendingOrders.length,
    };
  }

  async getDashboard(id: number, query: StoreDashboardDto) {
    this.assertContextStore(id);
    const { start_date, end_date } = query;

    // Default last 30 days
    const startDate =
      start_date || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const endDate = end_date || new Date();

    // Base metrics
    const [
      totalOrdersCount,
      totalRevenue,
      productsLowStockCount,
      activeCustomersCount,
      recentOrders,
      topProducts,
      salesByPeriod,
    ] = await Promise.all([
      // Total orders count in period
      this.prisma.orders.count({
        where: {
          store_id: id,
          created_at: { gte: startDate },
          state: { not: 'cancelled' },
        },
      }),

      // Total revenue
      this.prisma.orders.aggregate({
        where: {
          store_id: id,
          created_at: { gte: startDate },
          state: 'finished',
        },
        _sum: { grand_total: true },
      }),

      // Products with low stock (less than 10 units)
      this.prisma.products.count({
        where: {
          store_id: id,
          state: 'active',
          stock_quantity: { lt: 10, gte: 0 },
        },
      }),

      // Active customers (unique customers who made orders)
      this.prisma.orders
        .findMany({
          where: {
            store_id: id,
            created_at: { gte: startDate },
            state: { not: 'cancelled' },
          },
          select: { customer_id: true },
          distinct: ['customer_id'],
        })
        .then((orders) => orders.length),

      // Recent orders (last 10)
      this.prisma.orders.findMany({
        where: { store_id: id },
        include: {
          addresses_orders_billing_address_idToaddresses: {
            select: { id: true, city: true, country_code: true },
          },
        },
        orderBy: { created_at: 'desc' },
        take: 10,
      }),

      // Top selling products
      this.prisma.sales_order_items
        .findMany({
          where: {
            sales_orders: {
              store_id: id,
              created_at: { gte: startDate },
              state: { not: 'cancelled' },
            },
          },
          include: {
            products: {
              select: { name: true },
            },
          },
          orderBy: {
            quantity: 'desc',
          },
          take: 10,
        })
        .then((items) => {
          const grouped = items.reduce(
            (acc, item) => {
              const key = item.product_id;
              if (!acc[key]) {
                acc[key] = {
                  product_id: item.product_id,
                  product_name: item.products?.name || 'Unknown',
                  quantity: 0,
                  total_price: 0,
                };
              }
              acc[key].quantity += item.quantity;
              acc[key].total_price += Number(item.total_price || 0);
              return acc;
            },
            {} as Record<
              number,
              {
                product_id: number;
                product_name: string;
                quantity: number;
                total_price: number;
              }
            >,
          );
          return Object.values(grouped).sort(
            (a: any, b: any) => b.quantity - a.quantity,
          );
        }),

      // Sales by day for chart (last 7 days)
      this.prisma.orders.findMany({
        where: {
          store_id: id,
          created_at: { gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
          state: 'finished',
        },
        select: {
          created_at: true,
          grand_total: true,
        },
        orderBy: { created_at: 'asc' },
      }),
    ]);

    // Process sales by period for chart
    const salesChart = salesByPeriod.reduce(
      (acc, order) => {
        const date = order.created_at.toISOString().split('T')[0];
        if (!acc[date]) acc[date] = 0;
        acc[date] += Number(order.grand_total || 0);
        return acc;
      },
      {} as Record<string, number>,
    );

    return {
      store_id: id,
      metrics: {
        total_orders: totalOrdersCount,
        total_revenue: totalRevenue._sum.grand_total || 0,
        low_stock_products: productsLowStockCount,
        active_customers: activeCustomersCount,
        revenue_today: 0, // Placeholder for more complex calculation
        revenue_this_week: Object.values(salesChart).reduce(
          (sum: number, val: number) => sum + val,
          0,
        ),
        average_order_value:
          totalOrdersCount > 0
            ? (totalRevenue._sum.grand_total || 0) / totalOrdersCount
            : 0,
      },
      recent_orders: recentOrders.map((order) => ({
        id: order.id,
        order_number: order.order_number,
        grand_total: order.grand_total,
        state: order.state,
        created_at: order.created_at,
        customer_location:
          order.addresses_orders_billing_address_idToaddresses?.country_code ||
          'Unknown',
      })),
      top_products: topProducts.slice(0, 5).map((item) => ({
        product_id: item.product_id,
        product_name: item.product_name,
        total_sold: item.quantity,
        total_revenue: item._sum.total_price || 0,
      })),
      sales_chart: Object.entries(salesChart).map(([date, total]) => ({
        date,
        total,
      })),
    };
  }

  async getGlobalDashboard() {
    // `stores` is not store-scoped in StorePrismaService: pin every store count
    // to the store of the request context so a store user never sees totals
    // of other tenants. A context without store matches nothing (id 0).
    const context = RequestContextService.getContext();
    const scope = context?.is_super_admin
      ? {}
      : { id: context?.store_id ?? 0 };

    // Get all stores counts by status
    const [
      totalStores,
      activeStores,
      inactiveStores,
      suspendedStores,
      draftStores,
      totalRevenue,
      totalOrders,
      totalProducts,
    ] = await Promise.all([
      // Total stores count
      this.prisma.stores.count({ where: scope }),

      // Active stores count
      this.prisma.stores.count({
        where: { ...scope, is_active: true },
      }),

      // Inactive stores count
      this.prisma.stores.count({
        where: { ...scope, is_active: false },
      }),

      // Suspended stores (assuming suspended means inactive with specific conditions)
      this.prisma.stores.count({
        where: {
          ...scope,
          is_active: false,
          // Add additional conditions if needed for suspended status
        },
      }),

      // Draft stores (assuming draft means recently created but not active)
      this.prisma.stores.count({
        where: {
          ...scope,
          is_active: false,
          created_at: {
            gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000), // Last 7 days
          },
        },
      }),

      // Total revenue from all finished orders
      this.prisma.orders.aggregate({
        where: {
          state: 'finished',
        },
        _sum: { grand_total: true },
      }),

      // Total orders count (excluding cancelled)
      this.prisma.orders.count({
        where: {
          state: { not: 'cancelled' },
        },
      }),

      // Total products count (active products)
      this.prisma.products.count({
        where: {
          state: 'active',
        },
      }),
    ]);

    return {
      total_stores: totalStores,
      active_stores: activeStores,
      inactive_stores: inactiveStores,
      suspended_stores: suspendedStores,
      draft_stores: draftStores,
      total_revenue: totalRevenue._sum.grand_total || 0,
      total_orders: totalOrders,
      total_products: totalProducts,
    };
  }
}
