import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { RecipesService } from './recipes.service';
import { RecipeItemInputDto } from './dto/replace-recipe-items.dto';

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
   * Replaces the combo's components with `items`. Creates the base recipe
   * (yield 1 unit) when missing and reactivates an inactive one. Components
   * already in the recipe keep their waste / optional / notes settings, so an
   * edit from the product form never erases what the recipes screen set.
   */
  async syncComponents(
    productId: number,
    items: ComboComponentInput[],
  ): Promise<ComboComponentView[]> {
    if (!items.length) {
      throw new VendixHttpException(
        ErrorCodes.RECIPE_ITEMS_REQUIRED,
        'Agrega al menos un producto al combo.',
      );
    }
    const variantCount = await this.prisma.product_variants.count({
      where: { product_id: productId },
    });
    if (variantCount > 0) {
      throw new VendixHttpException(
        ErrorCodes.RECIPE_VARIANT_REQUIRED,
        'Este producto tiene variantes: arma los productos incluidos de cada variante desde Recetas.',
      );
    }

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
        await this.recipes.create({
          product_id: productId,
          yield_quantity: 1,
          yield_unit: 'unidad',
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
    if (recipe && !recipe.is_active) await this.recipes.restore(recipeId);

    return this.getComponents(productId);
  }
}
