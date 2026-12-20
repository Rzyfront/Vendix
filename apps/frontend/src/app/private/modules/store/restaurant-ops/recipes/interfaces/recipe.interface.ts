/**
 * Restaurant Suite — Phase B.
 * Source of truth for the Recipes / BOM domain in the frontend.
 *
 * Mirrors the Prisma models `recipes` and `recipe_items` plus the DTO
 * contracts exposed by `apps/backend/src/domains/store/recipes`.
 */

import { FormControl } from '@angular/forms';

/**
 * Variante del plato al que pertenece la receta (pasos 6-7 del plan
 * recetas-por-variante). Solo viaja cuando el backend expone el include
 * `product_variant` (paso 4 del plan); hasta entonces es `undefined` y la UI
 * trata la receta como base. Nunca se concatena en `product.name`: se pinta
 * como sub-línea propia (ver `recipes-list-page`).
 */
export interface RecipeProductVariant {
  id: number;
  name?: string | null;
  sku?: string | null;
  /** Imagen del catálogo asociada a la variante (`product_images`). */
  product_images?: { image_url: string } | null;
  attributes?:
    | Array<{ attribute_name: string; attribute_value: string }>
    | Record<string, unknown>
    | null;
}

export interface Recipe {
  id: number;
  store_id: number;
  product_id: number;
  product_variant_id?: number | null;
  product_variant?: RecipeProductVariant | null;
  yield_quantity: number | string;
  yield_unit: string;
  waste_percent: number | string;
  preparation_notes?: string | null;
  is_active: boolean;
  created_at: string | Date;
  updated_at: string | Date;

  // Populated by GET /store/recipes (list) and /store/recipes/:id (detail).
  product?: {
    id: number;
    name: string;
    sku?: string | null;
    description?: string | null;
    base_price?: number | string | null;
    stock_unit?: string | null;
    preparation_time_minutes?: number | null;
    is_ingredient?: boolean;
    is_sellable?: boolean;
    is_combo?: boolean;
    is_batch_produced?: boolean;
    product_images?: ProductProfileImageLike[] | null;
    /** Foto principal ya resuelta por el endpoint (cuando aplica). */
    image_url?: string | null;
  };
  items?: RecipeItem[];
  _count?: { items: number };
}

export interface RecipeItem {
  id: number;
  recipe_id: number;
  component_product_id: number;
  quantity: number | string;
  waste_percent: number | string;
  /// 'percent' (legacy) or 'absolute' (Fase UoM). The default `percent`
  /// preserves the existing behaviour for every existing row.
  waste_mode?: 'percent' | 'absolute';
  /// Absolute waste, in the component's minimum stock unit (ml, g, unit).
  /// Only used when `waste_mode='absolute'`.
  waste_absolute?: number | string;
  is_optional: boolean;
  /** Anotación libre del insumo ("picar fino", "sin cáscara"). */
  notes?: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  component_product?: {
    id: number;
    name: string;
    sku?: string | null;
    description?: string | null;
    state?: string | null;
    stock_unit?: string | null;
    stock_uom_id?: number | null;
    stock_uom?: { id?: number; code: string; name?: string } | null;
    is_ingredient?: boolean;
    is_sellable?: boolean;
    base_price?: number | string | null;
    cost_price?: number | string | null;
    product_images?: ProductProfileImageLike[] | null;
  };
}

/** Foto de producto tal como la devuelve el catálogo. */
export interface ProductProfileImageLike {
  id?: number;
  image_url: string;
  is_main?: boolean | null;
  alt_text?: string | null;
  sort_order?: number | null;
}

export interface CreateRecipeDto {
  product_id: number;
  // Recetas por variante (paso 6): la variante del plato producido. Solo se
  // envía cuando el yield elegido es una variante; el spread condicional del
  // form lo omite para productos simples (cero cambio de payload para ellos).
  product_variant_id?: number;
  yield_quantity: number;
  yield_unit: string;
  waste_percent?: number;
  preparation_notes?: string;
  is_active?: boolean;
}

// product_id (+ product_variant_id) binds the recipe to its finished product
// at creation and is immutable: the backend UpdateRecipeDto whitelist rejects
// it (400). Omit both.
export type UpdateRecipeDto = Partial<
  Omit<CreateRecipeDto, 'product_id' | 'product_variant_id'>
>;

export interface CreateRecipeItemDto {
  component_product_id: number;
  quantity: number;
  waste_percent?: number;
  waste_mode?: 'percent' | 'absolute';
  waste_absolute?: number;
  is_optional?: boolean;
  notes?: string | null;
}

// component_product_id is the immutable FK to the component product: the backend
// UpdateRecipeItemDto whitelist rejects it (400). Omit it so the type prevents
// sending it on update — swap a component via remove + add instead.
export type UpdateRecipeItemDto = Partial<
  Omit<CreateRecipeItemDto, 'component_product_id'>
>;

export interface ReplaceRecipeItemDto {
  id?: number | null;
  component_product_id: number;
  quantity: number;
  waste_percent?: number;
  waste_mode?: 'percent' | 'absolute';
  waste_absolute?: number;
  is_optional?: boolean;
  notes?: string | null;
}

export interface RecipeQuery {
  page?: number;
  limit?: number;
  search?: string;
  is_active?: boolean;
  product_id?: number;
  // Filtro por variante (paso 4 del backend: `by-product/:id?variant_id=`).
  // Sin uso hasta que el backend lo exponga; el servicio ya lo reenviaría.
  product_variant_id?: number;
}

/** `GET /store/recipes/stats`: conteos de toda la tienda para las tarjetas. */
export interface RecipeStats {
  total: number;
  active: number;
  inactive: number;
  /** Líneas de ingredientes (`recipe_items`) de todas las recetas. */
  total_items: number;
}

/**
 * Compact shape of a product used by the recipe form to populate the
 * component selector. We deliberately only need a few fields. The list is
 * filtered client-side to products that are either ingredients
 * (`is_ingredient=true`) — for regular recipes/sub-recipes — or sellable
 * products (`is_sellable=true`) — for combo components.
 */
export interface RecipeIngredientOption {
  id: number;
  name: string;
  sku?: string | null;
  description?: string | null;
  state?: string | null;
  stock_unit?: string | null;
  stock_uom_id?: number | null;
  stock_uom?: { id?: number; code: string; name?: string } | null;
  base_price?: number | string | null;
  cost_price?: number | string | null;
  is_ingredient?: boolean;
  is_sellable?: boolean;
  /** Foto principal resuelta por el endpoint de productos. */
  image_url?: string | null;
}

/**
 * Single source of truth for the reactive shape of a `recipe_items` row.
 *
 * Both the recipe form page (which owns the FormArray and needs `id` for the
 * create/update/delete reconciliation) and the presentational items editor
 * (which only binds the editable fields) import this exact type, so the
 * `FormArray<FormGroup<RecipeItemFormControls>>` passed parent→child is a
 * single, identical type (avoids TS2719 "two unrelated types" errors).
 */
export interface RecipeItemFormControls {
  /** Present for persisted rows; null for newly added rows. */
  id: FormControl<number | null>;
  component_product_id: FormControl<number | null>;
  quantity: FormControl<number | null>;
  waste_percent: FormControl<number | null>;
  /// Waste mode (Fase UoM). `percent` uses waste_percent; `absolute` uses
  /// waste_absolute. Default `percent` for backward compatibility.
  waste_mode: FormControl<'percent' | 'absolute'>;
  /// Absolute waste, in the component's minimum stock unit.
  waste_absolute: FormControl<number | null>;
  is_optional: FormControl<boolean>;
  /// Anotación libre del insumo. Vacío = sin anotación (se envía `null`).
  notes: FormControl<string>;
}
