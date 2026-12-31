import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  localInstantFilter,
  resolveStoreTimezone,
} from '../../../../common/utils/store-timezone.util';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { ProductionOrdersService } from '../../production/production-orders.service';
import {
  ProductionSite,
  productionSiteWhere,
} from '../../production/production-site.util';
import {
  assertPlantAccess,
  PlantAccess,
  plantAccessWhere,
  resolvePlantAccess,
} from '../plants/plant-access.util';
import { findDefaultPlantId } from '../plants/plant-resolution.util';
import { ProductionOrdersListQueryDto } from '../dto';

export interface ProductionListUser {
  roles?: string[];
  permissions?: Array<{ name: string; status?: string }>;
}

const SITE_READ_PERMISSION: Record<ProductionSite, string> = {
  kitchen: 'store:production_orders:read',
  plant: 'store:manufacturing:orders:read',
};

/**
 * Orders each person may read: the kitchen ones with the permission of
 * Producción, the plant ones with the permission of Manufactura. The single
 * list never shows an order its reader could not open before.
 */
export function readableProductionSites(
  user: ProductionListUser | null | undefined,
): ProductionSite[] {
  const sites: ProductionSite[] = ['kitchen', 'plant'];
  if (user?.roles?.includes(UserRole.SUPER_ADMIN)) return sites;
  return sites.filter((site) =>
    (user?.permissions ?? []).some(
      (p) =>
        p.name === SITE_READ_PERMISSION[site] &&
        (p.status ?? 'active') === 'active',
    ),
  );
}

const LIST_INCLUDE = {
  product: { select: { id: true, name: true, sku: true, stock_unit: true } },
  product_variant: { select: { id: true, name: true } },
  sale_order: { select: { id: true, order_number: true, state: true } },
  recipe: {
    select: {
      id: true,
      is_active: true,
      status: true,
      yield_quantity: true,
      yield_unit: true,
    },
  },
  plant: { select: { id: true, name: true, code: true, is_active: true } },
} satisfies Prisma.production_ordersInclude;

/** The scoped client is untyped: this is what the list reads. */
type ListRow = Prisma.production_ordersGetPayload<{ include: typeof LIST_INCLUDE }>;

/**
 * QUI-1532 — the one list of «Órdenes de producción»: kitchen and plant orders
 * together, each row with its `site` so the screen opens the right detail. Only
 * a reading layer: creating, starting and completing stay in their own engine.
 *
 * An order without plant belongs to the default plant, the same rule used to
 * attribute its consumption (`production-attribution.util`).
 */
@Injectable()
export class ProductionOrdersListService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly productionOrders: ProductionOrdersService,
  ) {}

  private siteWhere(
    site: ProductionSite,
    access: PlantAccess,
    plant_id: number | undefined,
    includeWithoutPlant: boolean,
  ): Prisma.production_ordersWhereInput {
    const isPlantSite = site === 'plant';
    // A person assigned to plants cannot open a plant order without plant.
    const withoutPlant = includeWithoutPlant && !(isPlantSite && access.restricted);
    let plantWhere: Prisma.production_ordersWhereInput = {};
    if (plant_id != null) {
      plantWhere = withoutPlant
        ? { OR: [{ plant_id }, { plant_id: null }] }
        : { plant_id };
    } else if (isPlantSite) {
      plantWhere = plantAccessWhere(access);
    } else if (access.restricted) {
      // Same rule as the kitchen detail: another plant's order cannot be opened.
      plantWhere = { OR: [plantAccessWhere(access), { plant_id: null }] };
    }
    return {
      AND: [
        productionSiteWhere(site),
        plantWhere,
        ...(isPlantSite ? [{ order_number: { not: null } }] : []),
      ],
    };
  }

  async findAll(
    query: ProductionOrdersListQueryDto,
    user: ProductionListUser | null | undefined,
  ) {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const {
      page = 1,
      limit = 25,
      status,
      product_id,
      plant_id,
      origin,
      date_from,
      date_to,
      search,
    } = query ?? {};

    const access = await resolvePlantAccess(this.prisma);
    if (plant_id != null) assertPlantAccess(access, plant_id);
    const isDefaultPlant =
      plant_id != null &&
      (await findDefaultPlantId(this.prisma, store_id)) === plant_id;

    const created_at =
      date_from || date_to
        ? localInstantFilter(
            date_from,
            date_to,
            await resolveStoreTimezone(this.prisma, store_id),
          )
        : undefined;

    const term = search?.trim();
    const and: Prisma.production_ordersWhereInput[] = [
      {
        OR: readableProductionSites(user).map((site) =>
          this.siteWhere(site, access, plant_id, isDefaultPlant),
        ),
      },
    ];
    if (term) {
      const contains = { contains: term, mode: 'insensitive' as const };
      and.push({
        OR: [
          { order_number: contains },
          { product: { name: contains } },
          { sale_order: { order_number: contains } },
        ],
      });
    }
    const where: Prisma.production_ordersWhereInput = {
      AND: and,
      ...(status && { status }),
      ...(product_id && { product_id }),
      ...(origin && { order_id: origin === 'order' ? { not: null } : null }),
      ...(created_at && { created_at }),
    };

    const [rows, total] = await Promise.all([
      this.prisma.production_orders.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { id: 'desc' },
        include: LIST_INCLUDE,
      }),
      this.prisma.production_orders.count({ where }),
    ]);
    const data = await this.productionOrders.withRecipeState<ListRow>(store_id, rows);
    return {
      data: data.map((row) => ({ ...row, site: siteOf(row) })),
      total,
      page,
      limit,
    };
  }
}

/** Same rule as `productionSiteWhere`, for a row already read. */
function siteOf(row: {
  production_site: string | null;
  order_number: string | null;
  source: string | null;
}): ProductionSite {
  if (row.production_site === 'plant') return 'plant';
  if (row.production_site === 'kitchen') return 'kitchen';
  return row.order_number != null && row.source !== 'order' ? 'plant' : 'kitchen';
}
