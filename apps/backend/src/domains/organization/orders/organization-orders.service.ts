import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { packagingStockUnits } from '../../store/products/services/weight-stock-units.util';
import { OrganizationPrismaService } from '../../../prisma/services/organization-prisma.service';
import { OrganizationOrderQueryDto } from './dto/organization-order-query.dto';
import { Prisma } from '@prisma/client';
import { ResponseService } from '@common/responses/response.service';
import {
  localInstantFilter,
  resolveOrganizationTimezoneOrDefault,
} from '@common/utils/store-timezone.util';
import { RequestContextService } from '@common/context/request-context.service';
import { OrderPdfBuilder, OrderPdfData } from './services/order-pdf.builder';

/**
 * Org-native orders read service.
 *
 * `orders` no tiene `organization_id` directo — se consolida vía
 * `store_id IN (org_store_ids)` resuelto por `OrganizationPrismaService`.
 * El cliente Prisma usado es `baseClient.orders` (sin scope automático),
 * por eso el filtro de pertenencia debe construirse explícitamente en
 * cada query.
 */
@Injectable()
export class OrganizationOrdersService {
  private readonly logger = new Logger(OrganizationOrdersService.name);

  constructor(
    private readonly prisma: OrganizationPrismaService,
    private readonly responseService: ResponseService,
  ) {}

  private requireOrgId(): number {
    const orgId = RequestContextService.getOrganizationId();
    if (!orgId) {
      throw new BadRequestException('Organization context required');
    }
    return orgId;
  }

  private mapPaymentState(state: string): string {
    const stateMap: Record<string, string> = {
      pending: 'pending',
      succeeded: 'paid',
      failed: 'failed',
      authorized: 'pending',
      captured: 'paid',
      refunded: 'refunded',
      partially_refunded: 'partially_refunded',
    };
    return stateMap[state] || 'pending';
  }

  /**
   * Construye el `where` de orders aplicando el scope org/store.
   * - ORGANIZATION sin store_id → store_id IN (storeIds de la org)
   * - ORGANIZATION con store_id → store_id = X (validado)
   * - STORE → store_id = X (obligatorio, validado)
   */
  private async buildScopedOrdersWhere(params: {
    storeIdFilter?: string | number | null;
  }): Promise<Prisma.ordersWhereInput> {
    const organization_id = this.requireOrgId();
    const storeIdParsed =
      params.storeIdFilter == null || params.storeIdFilter === ''
        ? null
        : +params.storeIdFilter;

    if (storeIdParsed != null && Number.isNaN(storeIdParsed)) {
      throw new BadRequestException('store_id must be numeric');
    }

    const scoped = await this.prisma.getScopedWhere({
      organization_id,
      store_id_filter: storeIdParsed,
    });

    if (scoped.store_id != null) {
      return { store_id: scoped.store_id };
    }

    // Consolidado: store_id IN (storeIds activos de la org).
    const storeIds = await this.prisma.getStoreIdsForOrg(organization_id);
    if (storeIds.length === 0) {
      // Org sin stores activas → resultado vacío.
      return { store_id: { in: [] } };
    }
    return { store_id: { in: storeIds } };
  }

  /** Día (y hora) locales de la organización, con el último día completo. */
  private async createdAtRange(date_from?: string, date_to?: string) {
    const tz = await resolveOrganizationTimezoneOrDefault(
      this.prisma,
      this.requireOrgId(),
    );
    return localInstantFilter(date_from, date_to, tz);
  }

  async findAll(query: OrganizationOrderQueryDto) {
    const { page = 1, limit = 50, sort = 'created_at', order = 'desc' } = query;

    const skip = (page - 1) * limit;

    const scopedWhere = await this.buildScopedOrdersWhere({
      storeIdFilter: query.store_id,
    });

    const where: Prisma.ordersWhereInput = { ...scopedWhere };

    if (query.status) {
      where.state = query.status as any;
    }

    if (query.customer_id) {
      const customerIdNum = +query.customer_id;
      if (!Number.isNaN(customerIdNum)) {
        where.customer_id = customerIdNum;
      }
    }

    if (query.order_type) {
      where.channel = query.order_type as any;
    }

    if (query.search) {
      where.OR = [
        { order_number: { contains: query.search, mode: 'insensitive' } },
        { internal_notes: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    if (query.date_from || query.date_to) {
      where.created_at = await this.createdAtRange(
        query.date_from,
        query.date_to,
      );
    }

    if (query.min_amount || query.max_amount) {
      where.grand_total = {};
      if (query.min_amount) {
        where.grand_total.gte = query.min_amount;
      }
      if (query.max_amount) {
        where.grand_total.lte = query.max_amount;
      }
    }

    const [data, total] = await Promise.all([
      this.prisma.orders.findMany({
        where,
        include: {
          stores: {
            select: {
              id: true,
              name: true,
              store_code: true,
            },
          },
          users: {
            select: {
              id: true,
              first_name: true,
              last_name: true,
              email: true,
            },
          },
          order_items: {
            select: {
              id: true,
              product_id: true,
              product_name: true,
              variant_sku: true,
              quantity: true,
              unit_price: true,
              total_price: true,
            },
          },
          payments: {
            select: {
              id: true,
              state: true,
              amount: true,
            },
          },
        },
        skip,
        take: limit,
        orderBy: { [sort]: order },
      }),
      this.prisma.orders.count({ where }),
    ]);

    const orders = data.map((order) => this.toListItem(order));

    return {
      data: orders,
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Últimas N órdenes (default 5) para dashboards. Respeta scope org/store.
   */
  async findRecent(limit = 5, storeIdFilter?: string) {
    const safeLimit = Math.min(Math.max(+limit || 5, 1), 50);
    const scopedWhere = await this.buildScopedOrdersWhere({
      storeIdFilter,
    });

    const data = await this.prisma.orders.findMany({
      where: scopedWhere,
      include: {
        stores: {
          select: { id: true, name: true, store_code: true },
        },
        users: {
          select: { id: true, first_name: true, last_name: true, email: true },
        },
        payments: {
          select: { id: true, state: true, amount: true },
          take: 1,
          orderBy: { created_at: 'desc' },
        },
        order_items: {
          select: {
            id: true,
            product_id: true,
            product_name: true,
            quantity: true,
            unit_price: true,
            total_price: true,
          },
        },
      },
      orderBy: { created_at: 'desc' },
      take: safeLimit,
    });

    return data.map((order) => this.toListItem(order));
  }

  async findOne(id: number) {
    const organization_id = this.requireOrgId();
    const storeIds = await this.prisma.getStoreIdsForOrg(organization_id);

    if (storeIds.length === 0) {
      return null;
    }

    const order = await this.prisma.orders.findFirst({
      where: { id, store_id: { in: storeIds } },
      include: {
        stores: {
          select: {
            id: true,
            name: true,
            store_code: true,
          },
        },
        users: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            email: true,
          },
        },
        order_items: {
          include: {
            products: {
              select: {
                id: true,
                name: true,
                sku: true,
              },
            },
            product_variants: {
              select: {
                id: true,
                sku: true,
                name: true,
              },
            },
          },
        },
        payments: {
          take: 1,
          orderBy: { created_at: 'desc' },
        },
        refunds: true,
      },
    });

    if (!order) {
      return null;
    }

    return {
      id: order.id,
      order_number: order.order_number,
      customer_id: order.customer_id,
      customer: order.users
        ? {
            id: order.users.id.toString(),
            first_name: order.users.first_name,
            last_name: order.users.last_name,
            email: order.users.email,
          }
        : null,
      store: {
        id: order.stores.id.toString(),
        name: order.stores.name,
        slug:
          order.stores.store_code ||
          order.stores.name.toLowerCase().replace(/\s+/g, '-'),
      },
      order_type: order.channel,
      status: order.state,
      payment_status: order.payments?.[0]
        ? this.mapPaymentState(order.payments[0].state)
        : 'pending',
      total_amount: Number(order.grand_total),
      subtotal: Number(order.subtotal_amount),
      tax_amount: Number(order.tax_amount),
      shipping_amount: Number(order.shipping_cost),
      discount_amount: Number(order.discount_amount),
      currency: order.currency,
      order_date: order.created_at?.toISOString(),
      // carril D / lina — D2: filtrar ítems cancelados antes de mapear.
      // Un item cancelado NO debe llegar al reporte de ventas de la
      // organización como línea contable — es merma o reversión, no
      // ingreso. La fuente primaria de totales (`orders.subtotal_amount`,
      // `tax_amount`, `grand_total`) ya excluye cancelados, pero este
      // map relee las líneas y las vuelve a sumar.
      items: order.order_items
        .filter((item: any) => !item.cancelled_at)
        .map((item: any) => ({
        id: item.id.toString(),
        product_id: item.product_id?.toString() || '',
        product_name: item.product_name,
        product_sku: item.variant_sku || item.products?.sku,
        quantity: item.quantity,
        unit_price: Number(item.unit_price),
        total_price: Number(item.total_price),
        variant: item.product_variants?.name,
      })),
      notes: order.internal_notes,
      created_at: order.created_at?.toISOString(),
      updated_at: order.updated_at?.toISOString(),
      estimated_ready_at: order.estimated_ready_at?.toISOString(),
      estimated_delivered_at: order.estimated_delivered_at?.toISOString(),
    };
  }

  async getStats(storeId?: string, dateFrom?: string, dateTo?: string) {
    const scopedWhere = await this.buildScopedOrdersWhere({
      storeIdFilter: storeId,
    });
    const where: Prisma.ordersWhereInput = { ...scopedWhere };

    if (dateFrom || dateTo) {
      where.created_at = await this.createdAtRange(dateFrom, dateTo);
    }

    const [orders, ordersByStatus, ordersByStore] = await Promise.all([
      this.prisma.orders.findMany({
        where,
        select: {
          state: true,
          grand_total: true,
          store_id: true,
          stores: {
            select: {
              name: true,
            },
          },
          payments: {
            select: {
              state: true,
            },
          },
        },
      }),
      this.prisma.orders.groupBy({
        by: ['state'],
        where,
        _count: { state: true },
      }),
      this.prisma.orders.groupBy({
        by: ['store_id'],
        where,
        _count: { store_id: true },
        _sum: { grand_total: true },
      }),
    ]);

    const totalOrders = orders.length;
    const totalRevenue = orders.reduce(
      (sum, o) => sum + Number(o.grand_total),
      0,
    );

    const ordersByStatusMap: Record<string, number> = {};
    for (const s of ordersByStatus) {
      ordersByStatusMap[s.state] = s._count.state;
    }

    const ordersByStoreList = ordersByStore.map((s) => ({
      store_id: s.store_id.toString(),
      store_name:
        orders.find((o) => o.store_id === s.store_id)?.stores?.name ||
        'Unknown',
      orders_count: s._count.store_id,
      revenue: Number(s._sum.grand_total) || 0,
    }));

    return {
      total_orders: totalOrders,
      pending_orders: ordersByStatusMap['pending_payment'] || 0,
      confirmed_orders: ordersByStatusMap['processing'] || 0,
      processing_orders: ordersByStatusMap['processing'] || 0,
      shipped_orders: ordersByStatusMap['shipped'] || 0,
      delivered_orders: ordersByStatusMap['delivered'] || 0,
      cancelled_orders: ordersByStatusMap['cancelled'] || 0,
      refunded_orders: ordersByStatusMap['refunded'] || 0,
      total_revenue: totalRevenue,
      pending_revenue: orders
        .filter((o) => o.state === 'pending_payment')
        .reduce((sum, o) => sum + Number(o.grand_total), 0),
      average_order_value: totalOrders > 0 ? totalRevenue / totalOrders : 0,
      orders_by_status: ordersByStatusMap,
      orders_by_store: ordersByStoreList,
    };
  }

  async generateInvoicePdf(id: number): Promise<Buffer> {
    const organization_id = this.requireOrgId();
    const storeIds = await this.prisma.getStoreIdsForOrg(organization_id);

    if (storeIds.length === 0) {
      throw new NotFoundException('Order not found');
    }

    const order = await this.prisma.orders.findFirst({
      where: { id, store_id: { in: storeIds } },
      include: {
        stores: {
          select: {
            id: true,
            name: true,
            store_code: true,
          },
        },
        users: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            email: true,
          },
        },
        order_items: {
          include: {
            products: {
              select: {
                id: true,
                name: true,
                sku: true,
              },
            },
            product_variants: {
              select: {
                id: true,
                sku: true,
                name: true,
              },
            },
          },
        },
        payments: {
          take: 1,
          orderBy: { created_at: 'desc' },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    const customerName = order.users
      ? `${order.users.first_name} ${order.users.last_name}`
      : 'Guest';

    const pdfData: OrderPdfData = {
      order_number: order.order_number,
      order_date: order.created_at?.toISOString() || new Date().toISOString(),
      customer_name: customerName,
      customer_email: order.users?.email,
      store_name: order.stores.name,
      currency: order.currency || 'COP',
      // carril D / lina — D2: filtrar cancelados también en este map
      // (PDF de orden a nivel organización). Sin filtro, un item
      // cancelado se imprime como línea cobrable en el PDF.
      items: order.order_items
        .filter((item: any) => !item.cancelled_at)
        .map((item: any) => ({
        description: item.product_name || item.products?.name || 'Product',
        quantity: item.quantity,
        unit_price: Number(item.unit_price),
        total_price: Number(item.total_price),
        applied_price_tier_name:
          (item as { applied_price_tier_name_snapshot?: string | null })
            .applied_price_tier_name_snapshot ?? null,
        // En una línea de PESO es la pesada en unidades de stock, no un
        // empaque: el PDF no debe imprimir "× 180 unid/empaque".
        stock_units_consumed: packagingStockUnits(
          item as { weight?: unknown; stock_units_consumed?: number | null },
        ),
        // Serial number(s) snapshot (CSV) for serialized products (QUI-431).
        serial_numbers_snapshot:
          (item as { serial_numbers_snapshot?: string | null })
            .serial_numbers_snapshot ?? null,
      })),
      subtotal: Number(order.subtotal_amount),
      tax_amount: Number(order.tax_amount),
      shipping_amount: Number(order.shipping_cost),
      discount_amount: Number(order.discount_amount),
      total_amount: Number(order.grand_total),
      status: order.state,
      payment_status: order.payments?.[0]
        ? this.mapPaymentState(order.payments[0].state)
        : 'pending',
    };

    return OrderPdfBuilder.generate(pdfData);
  }

  /**
   * Mapping interno reutilizado por findAll y findRecent.
   */
  private toListItem(order: any) {
    return {
      id: order.id,
      order_number: order.order_number,
      customer_id: order.customer_id,
      customer: order.users
        ? {
            id: order.users.id.toString(),
            first_name: order.users.first_name,
            last_name: order.users.last_name,
            email: order.users.email,
          }
        : null,
      store: {
        id: order.stores.id.toString(),
        name: order.stores.name,
        slug:
          order.stores.store_code ||
          order.stores.name.toLowerCase().replace(/\s+/g, '-'),
      },
      order_type: order.channel,
      status: order.state,
      payment_status: order.payments?.[0]
        ? this.mapPaymentState(order.payments[0].state)
        : 'pending',
      total_amount: Number(order.grand_total),
      subtotal: Number(order.subtotal_amount),
      tax_amount: Number(order.tax_amount),
      shipping_amount: Number(order.shipping_cost),
      discount_amount: Number(order.discount_amount),
      currency: order.currency,
      order_date: order.created_at?.toISOString(),
      items_count: order.order_items?.length || 0,
      notes: order.internal_notes,
      created_at: order.created_at?.toISOString(),
      updated_at: order.updated_at?.toISOString(),
      estimated_ready_at: order.estimated_ready_at?.toISOString(),
      estimated_delivered_at: order.estimated_delivered_at?.toISOString(),
    };
  }
}
