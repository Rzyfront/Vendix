import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { RequestContextService } from '@common/context/request-context.service';

import { OrgStockLevelQueryDto } from './dto/org-stock-level-query.dto';
import { deriveUoMSplit } from '../../../store/inventory/shared/helpers/uom-display.helper';

/**
 * Org-native stock-levels read service.
 *
 * Reads `stock_levels` rows across every store of the organization in
 * context. `stock_levels` is NOT registered in `OrganizationPrismaService`
 * (it is a relational-scope target of `StorePrismaService` only), so we use
 * `GlobalPrismaService` and filter explicitly by:
 *
 *   - `inventory_locations.organization_id = orgId` (consolidation), and
 *   - optionally `inventory_locations.store_id = breakdownStoreId`.
 *
 * Operating scope decides whether `store_id` is optional (ORGANIZATION) or
 * required (STORE). The scope decision is centralised in
 * `OrganizationPrismaService.getScopedWhere`.
 *
 * NOTE: Mutations are intentionally not exposed here. Stock writes for ORG_ADMIN
 * always go through the `/organization/inventory/transfers` flow (already
 * scope-validated by `OperatingScopeService.validateLocationScope`). Direct
 * stock adjustments at org-wide level are out of scope for Phase 2.
 */
@Injectable()
export class OrgStockLevelsService {
  private readonly logger = new Logger(OrgStockLevelsService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly orgPrisma: OrganizationPrismaService,
    private readonly operatingScope: OperatingScopeService,
  ) {}

  private requireOrgId(): number {
    const orgId = RequestContextService.getOrganizationId();
    if (!orgId) {
      throw new BadRequestException('Organization context required');
    }
    return orgId;
  }

  /**
   * Resolves the `store_id`-aware where clause for a given query.
   *
   * Returns `{ organization_id, store_id? }`:
   *   - ORGANIZATION + no store_id → `{ organization_id }` (consolidated)
   *   - ORGANIZATION + store_id    → `{ organization_id, store_id }` (breakdown)
   *   - STORE                      → store_id required, validated against org
   */
  private async resolveScopedWhere(storeIdFilter?: number) {
    const organization_id = this.requireOrgId();
    return this.orgPrisma.getScopedWhere({
      organization_id,
      store_id_filter: storeIdFilter ?? null,
    });
  }

  /**
   * List stock levels across the org. The shape mirrors
   * `/store/inventory/stock-levels` so the frontend table can be reused.
   *
   * The breakdown filter (`store_id`) restricts results to locations of that
   * store; otherwise rows from every store of the org are returned.
   */
  async findAll(query: OrgStockLevelQueryDto) {
    const where = await this.buildListWhere(query);

    const page = query.page && query.page > 0 ? query.page : 1;
    const limit = query.limit && query.limit > 0 ? query.limit : 25;
    const skip = (page - 1) * limit;

    const [rows, total] = await Promise.all([
      this.prisma.stock_levels.findMany({
        where,
        include: {
          products: {
            select: {
              id: true,
              name: true,
              sku: true,
              is_ingredient: true,
              purchase_to_stock_factor: true,
              stock_unit: true,
            },
          },
          product_variants: {
            select: { id: true, name: true, sku: true },
          },
          inventory_locations: {
            select: {
              id: true,
              name: true,
              code: true,
              store_id: true,
              stores: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: this.buildOrderBy(query),
        skip,
        take: limit,
      }),
      this.prisma.stock_levels.count({ where }),
    ]);

    return {
      data: rows.map((r) => this.toFlatRow(r)),
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / Math.max(limit, 1)),
      },
    };
  }

  /**
   * Totals over the WHOLE filtered inventory (same filters as {@link findAll},
   * pagination ignored), so the cards never depend on the loaded page.
   */
  async getSummary(query: OrgStockLevelQueryDto) {
    const where = await this.buildListWhere(query);

    const [totals, out_of_stock] = await Promise.all([
      this.prisma.stock_levels.aggregate({
        where,
        _count: { _all: true },
        _sum: { quantity_available: true, quantity_reserved: true },
      }),
      this.prisma.stock_levels.count({
        where: { ...where, quantity_available: { lte: 0 } },
      }),
    ]);

    return {
      total: totals._count._all,
      available_quantity: totals._sum.quantity_available ?? 0,
      reserved_quantity: totals._sum.quantity_reserved ?? 0,
      out_of_stock,
    };
  }

  /**
   * Stores and locations of the org that have stock records, for the list
   * filters. Inactive stores are left out of `stores` because `store_id` only
   * accepts active stores; their locations remain selectable.
   */
  async getFilterOptions(query: OrgStockLevelQueryDto) {
    const scoped = await this.resolveScopedWhere(query.store_id);

    const rows = await this.prisma.inventory_locations.findMany({
      where: { ...this.buildLocationFilter(scoped), stock_levels: { some: {} } },
      select: {
        id: true,
        name: true,
        store_id: true,
        stores: { select: { id: true, name: true, is_active: true } },
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });

    const stores = new Map<number, { id: number; name: string }>();
    for (const { stores: store } of rows) {
      if (store?.is_active) {
        stores.set(store.id, { id: store.id, name: store.name });
      }
    }

    return {
      stores: [...stores.values()].sort((a, b) =>
        a.name.localeCompare(b.name, 'es'),
      ),
      locations: rows.map((row) => ({
        id: row.id,
        name: row.name,
        store_id: row.store_id ?? null,
        store_name: row.stores?.name ?? null,
      })),
    };
  }

  /** Single where for the list and its totals: both always match. */
  private async buildListWhere(
    query: OrgStockLevelQueryDto,
  ): Promise<Prisma.stock_levelsWhereInput> {
    const scoped = await this.resolveScopedWhere(query.store_id);
    const terms = (query.search ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 6);

    return {
      ...(query.product_id != null ? { product_id: query.product_id } : {}),
      ...(query.product_variant_id != null
        ? { product_variant_id: query.product_variant_id }
        : {}),
      ...(query.location_id != null ? { location_id: query.location_id } : {}),
      ...(query.only_out_of_stock ? { quantity_available: { lte: 0 } } : {}),
      // Every term must match some visible name ("camisa norte").
      ...(terms.length > 0
        ? {
            AND: terms.map((term) => {
              const name = { contains: term, mode: 'insensitive' as const };
              return {
                OR: [
                  { products: { name } },
                  { product_variants: { name } },
                  { inventory_locations: { name } },
                  { inventory_locations: { stores: { name } } },
                ],
              };
            }),
          }
        : {}),
      inventory_locations: this.buildLocationFilter(scoped),
    };
  }

  /** `id` always closes the order so pages never repeat or skip rows. */
  private buildOrderBy(
    query: OrgStockLevelQueryDto,
  ): Prisma.stock_levelsOrderByWithRelationInput[] {
    const direction = query.sort_order ?? 'asc';
    switch (query.sort_by) {
      case 'product_name':
        return [{ products: { name: direction } }, { id: 'asc' }];
      case 'store_name':
        return [
          { inventory_locations: { stores: { name: direction } } },
          { id: 'asc' },
        ];
      default:
        return [{ id: 'asc' }];
    }
  }

  /**
   * Flattens Prisma nested relations into the contract expected by the
   * frontend (see `OrgStockLevelRow` in
   * `apps/frontend/.../inventory/services/org-inventory.service.ts`).
   */
  private toFlatRow(row: {
    id: number;
    product_id: number;
    product_variant_id: number | null;
    location_id: number;
    quantity_on_hand: number;
    quantity_reserved: number;
    quantity_available: number;
    reorder_point: number | null;
    products: {
      id: number;
      name: string | null;
      sku: string | null;
      is_ingredient?: boolean | null;
      purchase_to_stock_factor?: number | null;
      stock_unit?: string | null;
    } | null;
    product_variants: {
      id: number;
      name: string | null;
      sku: string | null;
    } | null;
    inventory_locations: {
      id: number;
      name: string | null;
      code: string | null;
      store_id: number | null;
      stores: { id: number; name: string | null } | null;
    } | null;
  }) {
    // Modelo B: surface the sealed/open split so the org list can show the
    // sealed unit count (e.g. "9") as the headline instead of the raw total
    // in minimum stock units (e.g. 9680 ml). `quantity` stays as the canonical
    // total so existing consumers and valuation remain unchanged.
    const uom = deriveUoMSplit({
      quantity_on_hand: row.quantity_on_hand,
      products: row.products
        ? {
            is_ingredient: row.products.is_ingredient ?? false,
            purchase_to_stock_factor: row.products.purchase_to_stock_factor,
            stock_unit: row.products.stock_unit,
          }
        : null,
    });

    return {
      id: row.id,
      product_id: row.product_id,
      product_name: row.products?.name ?? null,
      product_sku: row.products?.sku ?? null,
      variant_id: row.product_variant_id,
      variant_name: row.product_variants?.name ?? null,
      variant_sku: row.product_variants?.sku ?? null,
      location_id: row.location_id,
      location_name: row.inventory_locations?.name ?? null,
      location_code: row.inventory_locations?.code ?? null,
      store_id: row.inventory_locations?.store_id ?? null,
      store_name: row.inventory_locations?.stores?.name ?? null,
      quantity: row.quantity_on_hand,
      reserved_quantity: row.quantity_reserved,
      available_quantity: row.quantity_available,
      min_stock_threshold: row.reorder_point,
      // UoM split (null for non-ingredients / retail).
      sealed_units: uom.sealed_units,
      open_remaining: uom.open_remaining,
      total_volume: uom.total_volume,
      capacity: uom.capacity,
      stock_uom_code: uom.stock_uom_code,
    };
  }

  async findByProduct(productId: number, query: OrgStockLevelQueryDto) {
    return this.findAll({ ...query, product_id: productId });
  }

  async findByLocation(locationId: number, query: OrgStockLevelQueryDto) {
    const scoped = await this.resolveScopedWhere(query.store_id);
    // Validate that the location belongs to the org/store scope.
    await this.operatingScope.validateLocationScope(
      scoped.organization_id,
      [locationId],
    );
    return this.findAll({ ...query, location_id: locationId });
  }

  /**
   * Stock alerts: rows where quantity_available <= reorder_point.
   * Uses the same org-wide where; cross-store breakdown via `store_id`.
   */
  async getStockAlerts(query: OrgStockLevelQueryDto) {
    const scoped = await this.resolveScopedWhere(query.store_id);
    const locationFilter = this.buildLocationFilter(scoped);
    const where = {
      quantity_available: {
        lte: this.prisma.stock_levels.fields.reorder_point,
      },
      ...(query.product_id != null ? { product_id: query.product_id } : {}),
      ...(query.product_variant_id != null
        ? { product_variant_id: query.product_variant_id }
        : {}),
      ...(query.location_id != null ? { location_id: query.location_id } : {}),
      inventory_locations: locationFilter,
    };

    const data = await this.prisma.stock_levels.findMany({
      where,
      include: {
        products: { select: { id: true, name: true, sku: true } },
        product_variants: {
          select: { id: true, name: true, sku: true },
        },
        inventory_locations: {
          select: { id: true, name: true, code: true, store_id: true },
        },
      },
      orderBy: [{ quantity_available: 'asc' }],
    });

    return { data };
  }

  /**
   * Single row read scoped to the org. Returns `null` if the row exists but
   * its location does not belong to the current org scope.
   */
  async findOne(id: number) {
    const scoped = await this.resolveScopedWhere();
    return this.prisma.stock_levels.findFirst({
      where: {
        id,
        inventory_locations: this.buildLocationFilter(scoped),
      },
      include: {
        products: { select: { id: true, name: true, sku: true } },
        product_variants: {
          select: { id: true, name: true, sku: true },
        },
        inventory_locations: {
          select: { id: true, name: true, code: true, store_id: true },
        },
      },
    });
  }

  /**
   * Builds the relational filter applied to `stock_levels.inventory_locations`
   * to enforce org/store scoping.
   */
  private buildLocationFilter(scoped: {
    organization_id: number;
    store_id?: number;
  }) {
    if (scoped.store_id != null) {
      return {
        organization_id: scoped.organization_id,
        store_id: scoped.store_id,
      };
    }
    return { organization_id: scoped.organization_id };
  }
}
