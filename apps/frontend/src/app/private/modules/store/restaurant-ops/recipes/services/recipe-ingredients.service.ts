import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { forkJoin, Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { environment } from '../../../../../../../environments/environment';
import { RecipeIngredientOption } from '../interfaces';

interface ApiResponse<T> {
  success: boolean;
  data: T;
  meta?: any;
}

/** Page size per branch (ingredients + sellable) for remote ingredient search. */
export const INGREDIENT_SEARCH_LIMIT = 50;

export interface RecipeIngredientSearchResult {
  items: RecipeIngredientOption[];
  truncated: boolean;
}

/**
 * Read-only helper service for the recipe form's component selector.
 *
 * Searches the store catalog on the server for valid recipe components:
 *  - Regular recipes / sub-recipes: ingredients (`is_ingredient=true`).
 *  - Combos / sellable components: sellable products (`is_sellable=true`).
 *
 * `GET /store/products` does not expose an OR filter for those two flags, so
 * `searchIngredients` runs both active-only queries in parallel and merges by
 * product id (ingredients first). Errors propagate to the caller so the UI can
 * show an explicit error state with retry instead of an empty list.
 */
@Injectable({ providedIn: 'root' })
export class RecipeIngredientsService {
  private readonly apiUrl = environment.apiUrl;
  private http = inject(HttpClient);

  searchIngredients(
    search?: string,
    limit = INGREDIENT_SEARCH_LIMIT,
  ): Observable<RecipeIngredientSearchResult> {
    const trimmed = (search ?? '').trim();
    const buildParams = (flag: 'is_ingredient' | 'is_sellable') => {
      let params = new HttpParams()
        .set('limit', String(limit))
        .set('state', 'active')
        .set(flag, 'true');
      if (trimmed) {
        params = params.set('search', trimmed);
      }
      return params;
    };

    return forkJoin([
      this.http.get<ApiResponse<any[]>>(`${this.apiUrl}/store/products`, {
        params: buildParams('is_ingredient'),
      }),
      this.http.get<ApiResponse<any[]>>(`${this.apiUrl}/store/products`, {
        params: buildParams('is_sellable'),
      }),
    ]).pipe(
      map(([ingredientsRes, sellableRes]) => {
        const ingredientRows = ingredientsRes?.data ?? [];
        const sellableRows = sellableRes?.data ?? [];
        const byId = new Map<number, RecipeIngredientOption>();

        for (const p of [...ingredientRows, ...sellableRows]) {
          if (!p || byId.has(p.id)) continue;
          if (p.product_type === 'service') continue;
          if (p.is_ingredient !== true && p.is_sellable !== true) continue;
          byId.set(p.id, this.mapRow(p));
        }

        return {
          items: Array.from(byId.values()),
          truncated:
            ingredientRows.length >= limit || sellableRows.length >= limit,
        };
      }),
    );
  }

  /**
   * Backwards-compatible wrapper returning only the merged options array.
   */
  listIngredients(
    search?: string,
    limit = INGREDIENT_SEARCH_LIMIT,
  ): Observable<RecipeIngredientOption[]> {
    return this.searchIngredients(search, limit).pipe(map((res) => res.items));
  }

  private mapRow(p: any): RecipeIngredientOption {
    const stockUnit =
      (p.stock_unit ?? '').toString().trim() ||
      (p.stock_uom?.code ?? '').toString().trim() ||
      null;
    return {
      id: p.id,
      name: p.name,
      sku: p.sku ?? null,
      description: p.description ?? null,
      state: p.state ?? null,
      stock_unit: stockUnit,
      stock_uom_id: p.stock_uom_id ?? null,
      stock_uom: p.stock_uom ?? null,
      base_price: p.base_price ?? null,
      cost_price: p.cost_price ?? null,
      is_ingredient: p.is_ingredient === true,
      is_sellable: p.is_sellable === true,
      // Miniatura del insumo: el selector searchable la pinta como avatar
      // (`SelectorOption.imageUrl`). El endpoint de productos ya resuelve
      // `image_url` con la foto principal.
      image_url:
        p.image_url ??
        p.product_images?.find((img: any) => img?.is_main)?.image_url ??
        p.product_images?.[0]?.image_url ??
        null,
    };
  }
}
