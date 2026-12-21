import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Observable, of, throwError } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';
import type { OptionDeltaParts } from '../../../../../shared/utils/option-pricing.util';

export interface PosProductOption {
  id: number;
  name: string;
  /** Decimal string (or number) — display/preview only, the server recalculates. */
  price_delta: string | number | null;
  /** Producto al que apunta la adición; `image_url` ya viene firmada. */
  component_product?: { id: number; name: string; image_url?: string | null } | null;
}

/** Nota escrita por el cajero para una adición elegida. */
export interface PosOptionNote {
  option_id: number;
  note: string;
}

export interface PosProductOptionGroup {
  id: number;
  name: string;
  description?: string | null;
  min_select: number;
  max_select: number;
  is_required: boolean;
  scope: 'per_unit' | 'per_line';
  options: PosProductOption[];
}

/** Result of the add-on selector: ids go to the server, the rest is display only. */
export interface PosOptionSelection {
  option_ids: number[];
  /** Notas por adición (solo las escritas); viajan al servidor junto a `option_ids`. */
  option_notes?: PosOptionNote[];
  labels: string[];
  /** Σ price_delta for quantity 1 (preview only). */
  delta: number;
  /** per_unit/per_line sums: the cart re-derives the unit delta per quantity. */
  delta_parts: OptionDeltaParts;
  /**
   * Unidades elegidas en el selector. Solo viaja con `[showQuantity]` (cuenta de
   * la mesa); el POS no lo usa y agrega una unidad como siempre.
   */
  quantity?: number;
}

/** Aviso cuando los grupos de adiciones no se pudieron cargar (red o servidor). */
export const OPTION_GROUPS_LOAD_FAILED_MESSAGE =
  'No se pudieron cargar las adiciones, intenta de nuevo';

/**
 * Los grupos de adiciones no llegaron por una falla de red o del servidor. El
 * llamador no agrega el producto: la mesa y el QR ya no mandan `option_ids`
 * vacío, así que el servidor no frenaría un grupo obligatorio sin elegir.
 */
export class OptionGroupsLoadError extends Error {
  constructor() {
    super(OPTION_GROUPS_LOAD_FAILED_MESSAGE);
    this.name = 'OptionGroupsLoadError';
  }
}

/** Red caída (status 0) o error del servidor (5xx). */
function isLoadFailure(error: unknown): boolean {
  if (!(error instanceof HttpErrorResponse)) return true;
  return error.status === 0 || error.status >= 500;
}

/**
 * Add-ons (adiciones) available for a product in the POS.
 * Endpoint returns an empty list when `product_options.enabled` is off.
 */
@Injectable({ providedIn: 'root' })
export class PosProductOptionsService {
  private readonly http = inject(HttpClient);
  private readonly apiUrl = `${environment.apiUrl}/store/product-option-groups`;

  getGroupsForProduct(productId: number): Observable<PosProductOptionGroup[]> {
    return this.http
      .get<{ data?: PosProductOptionGroup[] } | PosProductOptionGroup[]>(
        `${this.apiUrl}/for-product/${productId}`,
      )
      .pipe(
        map((response) => {
          const data = Array.isArray(response) ? response : response?.data;
          return (data ?? []).filter((g) => (g.options?.length ?? 0) > 0);
        }),
        // QUI-1277: una falla de red o del servidor se propaga
        // (`OptionGroupsLoadError`) para no agregar el producto sin su
        // selector. Un 4xx (por ejemplo un rol sin permiso de lectura) sigue
        // como antes: sin adiciones, sin frenar la venta.
        catchError((error: unknown) =>
          isLoadFailure(error)
            ? throwError(() => new OptionGroupsLoadError())
            : of([] as PosProductOptionGroup[]),
        ),
      );
  }
}
