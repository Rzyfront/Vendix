import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { RecipesService } from './recipes.service';
import { RecipeItemInputDto } from './dto/replace-recipe-items.dto';
import { RequestContextService } from '@common/context/request-context.service';
import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';

/** One product included in a combo, as the product form edits it. */
export interface ComboComponentInput {
  product_id: number;
  quantity: number;
}

/** One product included in a combo, as the product detail returns it. */
export interface ComboComponentView extends ComboComponentInput {
  name: string;
  sku: string | null;
}

/** Base recipe of a combo with the item settings an edit must preserve. */
interface BaseRecipeRow {
  id: number;
  is_active: boolean;
  items: Array<{
    id: number;
    component_product_id: number;
    waste_percent: unknown;
    waste_mode: 'percent' | 'absolute';
    waste_absolute: unknown;
    is_optional: boolean;
    notes: string | null;
  }>;
}

/**
 * QUI-432 — the products a combo includes, edited from the product form in any
 * industry. A combo keeps the existing model: its components are the items of
 * the product's BASE recipe (`recipes` + `recipe_items`), so the kitchen
 * (restaurants) and the stock commit (other industries) explode it the same
 * way. Every write goes through {@link RecipesService} (`create`,
 * `replaceItems`, `restore`) and therefore keeps all its rules: quantity > 0,
 * no self reference, no cycles, components without variants.
 */
@Injectable()
export class ComboComponentsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly recipes: RecipesService,
  ) {}

  /** Components of the active base recipe; empty when the product has none. */
  async getComponents(productId: number): Promise<ComboComponentView[]> {
    const recipe = await this.prisma.recipes.findFirst({
      where: { product_id: productId, product_variant_id: null, is_active: true },
      select: {
        items: {
          orderBy: { id: 'asc' },
          select: {
            component_product_id: true,
            quantity: true,
            component_product: { select: { name: true, sku: true } },
          },
        },
      },
    });
    return (recipe?.items ?? []).map((item) => ({
      product_id: item.component_product_id,
      quantity: Number(item.quantity),
      name: item.component_product?.name ?? '',
      sku: item.component_product?.sku ?? null,
    }));
  }

  /**
   * Validates the components a combo will include WITHOUT writing anything, so
   * the product form can reject a bad list before the product itself is
   * persisted: never in a restaurant (there the recipes screen owns them), at
   * least one, quantity > 0, no repeated product, not the combo itself, and
   * each one an existing, active product of this store without variants nor
   * serial numbers. `productId` is omitted while creating; when given, the
   * combo itself must not have variants either.
   */
  async assertComponentsValid(
    items: ComboComponentInput[],
    productId?: number,
  ): Promise<void> {
    await this.assertNotRestaurant();
    if (!items.length) {
      throw new VendixHttpException(
        ErrorCodes.RECIPE_ITEMS_REQUIRED,
        'Agrega al menos un producto al combo.',
      );
    }
    const seen = new Set<number>();
    for (const item of items) {
      if (!(Number(item.quantity) > 0)) {
        throw new VendixHttpException(
          ErrorCodes.RECIPE_ITEM_INVALID_QUANTITY,
          'La cantidad de cada producto del combo debe ser mayor a 0.',
        );
      }
      if (productId != null && item.product_id === productId) {
        throw new VendixHttpException(
          ErrorCodes.RECIPE_SELF_REFERENCE,
          'Un combo no puede incluirse a sí mismo.',
        );
      }
      if (seen.has(item.product_id)) {
        throw new VendixHttpException(
          ErrorCodes.RECIPE_ITEM_DUP,
          'Un producto aparece dos veces en el combo: deja una sola fila y ajusta su cantidad.',
        );
      }
      seen.add(item.product_id);
    }

    const ids = [...seen];
    const found: Array<{
      id: number;
      name: string;
      state: string;
      requires_serial_numbers: boolean;
      _count: { product_variants: number };
    }> = await this.prisma.products.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        name: true,
        state: true,
        requires_serial_numbers: true,
        _count: { select: { product_variants: true } },
      },
    });
    const byId = new Map(found.map((p) => [p.id, p]));
    for (const id of ids) {
      const component = byId.get(id);
      if (!component || component.state === 'archived') {
        throw new VendixHttpException(
          ErrorCodes.RECIPE_COMPONENT_NOT_FOUND,
          `El producto ${id} del combo no existe o está archivado.`,
        );
      }
      if (component.state !== 'active') {
        throw new VendixHttpException(
          ErrorCodes.COMBO_COMPONENT_INACTIVE,
          `«${component.name}» está inactivo: actívalo o quítalo del combo.`,
        );
      }
      if (component.requires_serial_numbers) {
        throw new VendixHttpException(
          ErrorCodes.COMBO_COMPONENT_REQUIRES_SERIAL,
          `«${component.name}» exige número de serie y no puede incluirse en un combo.`,
        );
      }
      if (component._count.product_variants > 0) {
        throw new VendixHttpException(
          ErrorCodes.RECIPE_COMPONENT_HAS_VARIANTS,
          `«${component.name}» tiene variantes y no puede incluirse en un combo. Usa un producto simple por cada presentación.`,
        );
      }
    }
    if (productId != null) await this.assertComboWithoutVariants(productId);
  }

  /**
   * Restaurants keep their combos in Recetas (recipes permissions and the
   * restaurant gate): the product endpoints must not rewrite a kitchen recipe.
   */
  private async assertNotRestaurant(): Promise<void> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return;
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: { industries: true },
    });
    if (storeIsRestaurant(store?.industries)) {
      throw new VendixHttpException(
        ErrorCodes.COMBO_ITEMS_MANAGED_BY_RECIPES,
        'En restaurante los productos de un combo se arman desde Recetas.',
      );
    }
  }

  private async assertComboWithoutVariants(productId: number): Promise<void> {
    const variantCount = await this.prisma.product_variants.count({
      where: { product_id: productId },
    });
    if (variantCount > 0) {
      throw new VendixHttpException(
        ErrorCodes.RECIPE_VARIANT_REQUIRED,
        'Este producto tiene variantes: arma los productos incluidos de cada variante desde Recetas.',
      );
    }
  }

  /**
   * Replaces the combo's components with `items`. Creates the base recipe
   * (yield 1 unit) when missing and reactivates an inactive one. Components
   * already in the recipe keep their waste / optional / notes settings, so an
   * edit from the product form never erases what the recipes screen set.
   */
  async syncComponents(
    productId: number,
    items: ComboComponentInput[],
  ): Promise<ComboComponentView[]> {
    await this.assertComponentsValid(items, productId);

    const recipe: BaseRecipeRow | null = await this.prisma.recipes.findFirst({
      where: { product_id: productId, product_variant_id: null },
      select: {
        id: true,
        is_active: true,
        items: {
          select: {
            id: true,
            component_product_id: true,
            waste_percent: true,
            waste_mode: true,
            waste_absolute: true,
            is_optional: true,
            notes: true,
          },
        },
      },
    });
    const recipeId =
      recipe?.id ??
      (
        // Created INACTIVE: it only becomes active once its components were
        // stored, so a failed save never leaves an empty active recipe that
        // would sell the combo without deducting anything.
        await this.recipes.create({
          product_id: productId,
          yield_quantity: 1,
          yield_unit: 'unidad',
          is_active: false,
        })
      ).id;

    const existing = new Map(
      (recipe?.items ?? []).map((item) => [item.component_product_id, item]),
    );
    const merged: RecipeItemInputDto[] = items.map((item) => {
      const current = existing.get(item.product_id);
      if (!current) {
        return { component_product_id: item.product_id, quantity: item.quantity };
      }
      return {
        id: current.id,
        waste_percent: Number(current.waste_percent),
        waste_mode: current.waste_mode,
        waste_absolute: Number(current.waste_absolute),
        is_optional: current.is_optional,
        ...(current.notes != null && { notes: current.notes }),
        component_product_id: item.product_id,
        quantity: item.quantity,
      };
    });
    await this.recipes.replaceItems(recipeId, merged);
    if (!recipe || !recipe.is_active) await this.recipes.restore(recipeId);

    return this.getComponents(productId);
  }
}
