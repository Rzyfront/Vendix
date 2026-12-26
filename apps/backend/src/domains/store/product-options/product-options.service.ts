import { Injectable } from '@nestjs/common';
import { S3Service } from '@common/services/s3.service';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import { mergeStoreSettingsWithDefaults } from '../settings/defaults/default-store-settings';
import { industryAllowsKey } from '../../../common/access/module-industries';
import { ProductOptionGroupInputDto } from './dto/product-options.dto';
import type { UomRef } from '../../../common/money-kernel/uom-conversion';
import { addonUomError, checkAddonUom, sameUomCode } from '../kitchen-fire/addon-consumption';

/** Los del producto primero; en empate (lo normal: todos nacen en 0), el creado antes. */
const ASSIGNMENT_ORDER = [
  { product_id: { sort: 'asc', nulls: 'last' } },
  { sort_order: 'asc' },
  { id: 'asc' },
] satisfies Prisma.product_option_group_assignmentsOrderByWithRelationInput[];

const GROUP_INCLUDE = {
  options: {
    where: { is_active: true },
    orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
    include: {
      component_product: {
        select: {
          id: true,
          name: true,
          cost_price: true,
          // Imagen principal del componente (llave S3; se firma al leer).
          product_images: {
            orderBy: [{ is_main: 'desc' as const }, { sort_order: 'asc' as const }, { id: 'asc' as const }],
            take: 1,
            select: { image_url: true },
          },
        },
      },
    },
  },
  assignments: { orderBy: [{ sort_order: 'asc' }, { id: 'asc' }] },
} satisfies Prisma.product_option_groupsInclude;

type GroupWithOptions = Prisma.product_option_groupsGetPayload<{ include: typeof GROUP_INCLUDE }>;

/** Solo reglas y opciones: el carrito no pinta costo, foto ni enganches. */
const ONLINE_GROUP_INCLUDE = {
  options: {
    where: GROUP_INCLUDE.options.where,
    orderBy: GROUP_INCLUDE.options.orderBy,
  },
} satisfies Prisma.product_option_groupsInclude;

type OnlineOptionGroup = Prisma.product_option_groupsGetPayload<{
  include: typeof ONLINE_GROUP_INCLUDE;
}>;

/** Costo estimado de una opción: costo del componente × cantidad. Nunca digitado. */
export function estimatedOptionCost(
  cost_price: Prisma.Decimal | number | string | null | undefined,
  quantity: Prisma.Decimal | number | string,
): string | null {
  if (cost_price === null || cost_price === undefined) return null;
  return new Prisma.Decimal(cost_price).mul(new Prisma.Decimal(quantity)).toFixed(2);
}

/**
 * Grupos de adiciones reutilizables por tienda, enganchables a producto o
 * categoría. Cada opción apunta SIEMPRE a un componente (sin texto libre).
 */
@Injectable()
export class ProductOptionsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
  ) {}

  private storeId(): number {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return store_id;
  }

  /**
   * QUI-1277: «Adiciones» vive por su cuenta. Se venden al momento, en mesa y
   * en pedidos programados; «Pedidos programados» no las enciende ni las apaga.
   *
   * QUI-1001: Adiciones are a restaurant-only module. Outside restaurant they
   * do not exist for sale whatever the settings say: no groups and any option
   * id is rejected (`OPT_DISABLED`), drafts included. Stored groups stay.
   */
  async isEnabled(store_id: number): Promise<boolean> {
    const row = await this.readSettingsRow(store_id);
    if (!industryAllowsKey('products_option_groups', row?.stores?.industries ?? [])) {
      return false;
    }
    const settings = mergeStoreSettingsWithDefaults(row?.settings);
    return !!settings.product_options?.enabled;
  }

  /**
   * QUI-1277: productos que ofrecen adiciones en la tienda en línea, para que
   * «agregar rápido» abra la ficha en vez de venderlos sin preguntar. Vacío si
   * la tienda no las usa o no las permite en línea.
   */
  async onlineProductIds(store_id: number): Promise<number[]> {
    if (!(await this.isEnabled(store_id)) || !(await this.isAllowedOnline(store_id))) return [];
    const client = this.prisma.withoutScope() as unknown as Prisma.TransactionClient;
    const assignments = await client.product_option_group_assignments.findMany({
      where: { store_id, group: { store_id, is_active: true, options: { some: { is_active: true } } } },
      select: { product_id: true, category_id: true },
    });
    const ids = new Set(assignments.flatMap((a) => (a.product_id ? [a.product_id] : [])));
    const categoryIds = assignments.flatMap((a) => (a.category_id ? [a.category_id] : []));
    if (categoryIds.length) {
      const inCategories = await client.product_categories.findMany({
        where: { category_id: { in: categoryIds }, products: { store_id } },
        select: { product_id: true },
      });
      for (const { product_id } of inCategories) ids.add(product_id);
    }
    return [...ids];
  }

  /**
   * QUI-1005 — «Permitir adiciones en la tienda en línea». Solo lo leen la
   * vitrina y el checkout público; el POS sigue con `isEnabled`. Default
   * `true`: se lee con `!== false`. No sustituye a `isEnabled`, se suma.
   */
  async isAllowedOnline(store_id: number): Promise<boolean> {
    const row = await this.readSettingsRow(store_id);
    return mergeStoreSettingsWithDefaults(row?.settings).product_options?.allow_online !== false;
  }

  private async readSettingsRow(store_id: number) {
    const row = await this.prisma.store_settings.findFirst({
      where: { store_id },
      select: { settings: true, stores: { select: { industries: true } } },
    });
    return row;
  }

  private async present(group: GroupWithOptions, withCost = true) {
    const options = await Promise.all(
      group.options.map(async ({ component_product, ...option }) => {
        const key = component_product.product_images?.[0]?.image_url;
        return {
          ...option,
          component_product: {
            id: component_product.id,
            name: component_product.name,
            image_url: (await this.s3.signUrl(key)) ?? null,
          },
          ...(withCost
            ? { estimated_cost: estimatedOptionCost(component_product.cost_price, option.quantity) }
            : {}),
        };
      }),
    );
    return { ...group, options };
  }

  async list() {
    const groups = await this.prisma.product_option_groups.findMany({
      orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
      include: GROUP_INCLUDE,
    });
    return Promise.all(groups.map((g) => this.present(g)));
  }

  async findOne(id: number) {
    const group = await this.prisma.product_option_groups.findFirst({
      where: { id },
      include: GROUP_INCLUDE,
    });
    if (!group) throw new VendixHttpException(ErrorCodes.OPT_GROUP_NOT_FOUND);
    return this.present(group);
  }

  /** Reglas de negocio que el DTO no puede expresar. */
  private async validate(dto: ProductOptionGroupInputDto) {
    const min = dto.is_required ? Math.max(1, dto.min_select) : dto.min_select;
    if (min > dto.max_select) throw new VendixHttpException(ErrorCodes.OPT_GROUP_RULES);

    for (const option of dto.options) {
      if (!option.component_product_id) {
        throw new VendixHttpException(ErrorCodes.OPT_COMPONENT_REQUIRED);
      }
    }
    for (const a of dto.assignments ?? []) {
      if (!!a.product_id === !!a.category_id) {
        throw new VendixHttpException(ErrorCodes.OPT_ASSIGNMENT_TARGET);
      }
    }

    // Los componentes deben ser productos de la tienda (el cliente scoped filtra).
    const componentIds = [...new Set(dto.options.map((o) => o.component_product_id!))];
    const found = await this.prisma.products.findMany({
      where: { id: { in: componentIds } },
      select: {
        id: true,
        name: true,
        stock_unit: true,
        stock_uom: { select: { code: true, name: true, dimension: true, factor_to_base: true } },
      },
    });
    if (found.length !== componentIds.length) {
      throw new VendixHttpException(ErrorCodes.OPT_COMPONENT_REQUIRED);
    }
    await this.assertOptionUnits(dto, found);

    // La variante debe ser de ESE componente y de la tienda (el cliente
    // scoped filtra `product_variants` por `products.store_id`).
    const variantIds = [
      ...new Set(dto.options.map((o) => o.component_variant_id).filter((v): v is number => v != null)),
    ];
    if (variantIds.length) {
      const variants = await this.prisma.product_variants.findMany({
        where: { id: { in: variantIds } },
        select: { id: true, product_id: true },
      });
      const productOf = new Map(variants.map((v) => [v.id, v.product_id]));
      for (const option of dto.options) {
        if (option.component_variant_id == null) continue;
        if (productOf.get(option.component_variant_id) !== option.component_product_id) {
          throw new VendixHttpException(
            ErrorCodes.OPT_COMPONENT_REQUIRED,
            'La variante elegida no pertenece al componente de la adición.',
          );
        }
      }
    }

    const recipeIds = [
      ...new Set(dto.options.filter((o) => o.component_type === 'recipe').map((o) => o.component_product_id!)),
    ];
    if (recipeIds.length) {
      const withRecipe = await this.prisma.recipes.findMany({
        where: { product_id: { in: recipeIds }, is_active: true },
        select: { product_id: true },
      });
      const ok = new Set(withRecipe.map((r) => r.product_id));
      if (recipeIds.some((id) => !ok.has(id))) {
        throw new VendixHttpException(
          ErrorCodes.OPT_COMPONENT_REQUIRED,
          'La preparación elegida no tiene una receta activa.',
        );
      }
    }
    return min;
  }

  /**
   * QUI-1000 R5 — la unidad de cada adición debe convertirse a la unidad de
   * inventario de su insumo (misma regla que el descuento, `checkAddonUom`):
   * `250 g` sobre un insumo en `unidad`, o una unidad fuera del catálogo, se
   * rechazan al guardar en vez de fallar al vender. El catálogo solo se lee
   * si alguna adición trae una unidad distinta a la de su insumo.
   */
  private async assertOptionUnits(
    dto: ProductOptionGroupInputDto,
    components: Array<{
      id: number;
      name?: string | null;
      stock_unit?: string | null;
      stock_uom?: UomRef | null;
    }>,
  ): Promise<void> {
    const byId = new Map(components.map((c) => [c.id, c]));
    const pending = dto.options
      .map((option) => {
        const component = byId.get(option.component_product_id!);
        const stockCode = component?.stock_uom?.code ?? component?.stock_unit ?? null;
        const uom = (option.uom ?? '').trim();
        return { option, component, stockCode, uom };
      })
      .filter((o) => o.uom && o.stockCode && !sameUomCode(o.uom, o.stockCode));
    if (pending.length === 0) return;

    const units = (await this.prisma.units_of_measure.findMany({
      where: { is_active: true },
      select: { code: true, name: true, dimension: true, factor_to_base: true },
    })) as UomRef[];
    for (const { option, component, stockCode, uom } of pending) {
      const check = checkAddonUom(uom, { code: stockCode, uom: component?.stock_uom ?? null }, units);
      if (!check.ok) {
        throw addonUomError(check, {
          label: option.name,
          component: component?.name,
          addonUom: uom,
          stockUnit: stockCode!,
        });
      }
    }
  }

  private groupData(dto: ProductOptionGroupInputDto, min_select: number) {
    return {
      name: dto.name.trim(),
      description: dto.description ?? null,
      min_select,
      max_select: dto.max_select,
      is_required: dto.is_required,
      scope: dto.scope,
      sort_order: dto.sort_order ?? 0,
      is_active: dto.is_active ?? true,
    };
  }

  private optionData(option: ProductOptionGroupInputDto['options'][number], index: number) {
    return {
      name: option.name.trim(),
      price_delta: new Prisma.Decimal(option.price_delta),
      component_type: option.component_type,
      component_product_id: option.component_product_id!,
      component_variant_id: option.component_variant_id ?? null,
      quantity: new Prisma.Decimal(option.quantity),
      uom: option.uom ?? null,
      sort_order: option.sort_order ?? index,
      is_active: option.is_active ?? true,
    };
  }

  async create(dto: ProductOptionGroupInputDto) {
    const min = await this.validate(dto);
    const store_id = this.storeId();
    const group = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const created = await tx.product_option_groups.create({
        data: { store_id, ...this.groupData(dto, min) },
      });
      await tx.product_options.createMany({
        data: dto.options.map((o, i) => ({ store_id, group_id: created.id, ...this.optionData(o, i) })),
      });
      if (dto.assignments?.length) {
        await tx.product_option_group_assignments.createMany({
          data: dto.assignments.map((a, i) => ({
            store_id,
            group_id: created.id,
            product_id: a.product_id ?? null,
            category_id: a.category_id ?? null,
            sort_order: a.sort_order ?? i,
          })),
        });
      }
      return created;
    });
    return this.findOne(group.id);
  }

  /**
   * Reemplaza el grupo completo: opciones con id se actualizan, sin id se
   * crean, las ausentes se desactivan (las ventas viejas guardan su snapshot);
   * los enganches se reemplazan.
   */
  async replace(id: number, dto: ProductOptionGroupInputDto) {
    const store_id = this.storeId();
    const existing = await this.prisma.product_option_groups.findFirst({
      where: { id },
      include: { options: { select: { id: true } } },
    });
    if (!existing) throw new VendixHttpException(ErrorCodes.OPT_GROUP_NOT_FOUND);
    const min = await this.validate(dto);

    const ownOptionIds = new Set(existing.options.map((o) => o.id));
    for (const option of dto.options) {
      if (option.id && !ownOptionIds.has(option.id)) {
        throw new VendixHttpException(ErrorCodes.OPT_NOT_FOUND);
      }
    }

    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.product_option_groups.update({ where: { id }, data: this.groupData(dto, min) });

      const kept: number[] = [];
      for (const [i, option] of dto.options.entries()) {
        if (option.id) {
          await tx.product_options.update({ where: { id: option.id }, data: this.optionData(option, i) });
          kept.push(option.id);
        } else {
          const created = await tx.product_options.create({
            data: { store_id, group_id: id, ...this.optionData(option, i) },
          });
          kept.push(created.id);
        }
      }
      await tx.product_options.updateMany({
        where: { group_id: id, store_id, id: { notIn: kept } },
        data: { is_active: false },
      });

      await tx.product_option_group_assignments.deleteMany({ where: { group_id: id, store_id } });
      if (dto.assignments?.length) {
        await tx.product_option_group_assignments.createMany({
          data: dto.assignments.map((a, i) => ({
            store_id,
            group_id: id,
            product_id: a.product_id ?? null,
            category_id: a.category_id ?? null,
            sort_order: a.sort_order ?? i,
          })),
        });
      }
    });
    return this.findOne(id);
  }

  async deactivate(id: number) {
    const existing = await this.prisma.product_option_groups.findFirst({ where: { id } });
    if (!existing) throw new VendixHttpException(ErrorCodes.OPT_GROUP_NOT_FOUND);
    await this.prisma.product_option_groups.update({ where: { id }, data: { is_active: false } });
    return { id, is_active: false };
  }

  /**
   * Lo que `OptionPricingService.resolve` necesita para TODAS las líneas de un
   * carrito en línea: los dos ajustes y, por producto, los mismos grupos y en
   * el mismo orden que `applicableForProduct`. Consultas fijas, no por línea.
   */
  async onlineGroupsForProducts(store_id: number, product_ids: number[]) {
    const groupsByProduct = new Map<number, OnlineOptionGroup[]>();
    const row = await this.readSettingsRow(store_id);
    const { product_options } = mergeStoreSettingsWithDefaults(row?.settings);
    const enabled =
      industryAllowsKey('products_option_groups', row?.stores?.industries ?? []) &&
      !!product_options?.enabled;
    const allowed_online = product_options?.allow_online !== false;
    const ids = [...new Set(product_ids)];
    if (!enabled || !allowed_online || !ids.length) {
      return { enabled, allowed_online, groupsByProduct };
    }

    const client = this.prisma.withoutScope() as unknown as Prisma.TransactionClient;
    const categories = await client.product_categories.findMany({
      where: { product_id: { in: ids } },
      select: { product_id: true, category_id: true },
    });
    const categoryIds = [...new Set(categories.map((c) => c.category_id))];
    const assignments = await client.product_option_group_assignments.findMany({
      where: {
        store_id,
        OR: [
          { product_id: { in: ids } },
          ...(categoryIds.length ? [{ category_id: { in: categoryIds } }] : []),
        ],
        group: { is_active: true },
      },
      orderBy: ASSIGNMENT_ORDER,
      select: { group_id: true, product_id: true, category_id: true },
    });
    if (!assignments.length) return { enabled, allowed_online, groupsByProduct };

    const groups = await client.product_option_groups.findMany({
      where: { id: { in: [...new Set(assignments.map((a) => a.group_id))] }, store_id },
      include: ONLINE_GROUP_INCLUDE,
    });
    const byId = new Map(groups.map((g) => [g.id, g]));
    for (const id of ids) {
      const own = new Set(categories.filter((c) => c.product_id === id).map((c) => c.category_id));
      const groupIds = new Set(
        assignments
          .filter((a) => a.product_id === id || (a.category_id !== null && own.has(a.category_id)))
          .map((a) => a.group_id),
      );
      groupsByProduct.set(
        id,
        [...groupIds]
          .map((groupId) => byId.get(groupId))
          .filter((g): g is OnlineOptionGroup => !!g && g.options.length > 0),
      );
    }
    return { enabled, allowed_online, groupsByProduct };
  }

  /**
   * Grupos activos aplicables a un producto: los propios + los de sus
   * categorías, sin repetir el mismo grupo. Con el ajuste apagado → [].
   * `client` permite leer dentro de una transacción (sin scoping automático).
   */
  async applicableForProduct(
    store_id: number,
    product_id: number,
    options: { withCost?: boolean; client?: Prisma.TransactionClient } = {},
  ) {
    if (!(await this.isEnabled(store_id))) return [];
    const client = options.client ?? (this.prisma.withoutScope() as unknown as Prisma.TransactionClient);

    const categories = await client.product_categories.findMany({
      where: { product_id },
      select: { category_id: true },
    });
    const categoryIds = categories.map((c) => c.category_id);

    const assignments = await client.product_option_group_assignments.findMany({
      where: {
        store_id,
        OR: [{ product_id }, ...(categoryIds.length ? [{ category_id: { in: categoryIds } }] : [])],
        group: { is_active: true },
      },
      orderBy: ASSIGNMENT_ORDER,
      select: { group_id: true },
    });
    const groupIds = [...new Set(assignments.map((a) => a.group_id))];
    if (!groupIds.length) return [];

    const groups = await client.product_option_groups.findMany({
      where: { id: { in: groupIds }, store_id },
      include: GROUP_INCLUDE,
    });
    const byId = new Map(groups.map((g) => [g.id, g]));
    return Promise.all(
      groupIds
        .map((id) => byId.get(id))
        .filter((g): g is GroupWithOptions => !!g && g.options.length > 0)
        .map((g) => this.present(g, options.withCost ?? true)),
    );
  }
}
