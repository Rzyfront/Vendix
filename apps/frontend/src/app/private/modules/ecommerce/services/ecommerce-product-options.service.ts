import { Injectable, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { Observable, of, throwError } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';
import { environment } from '../../../../../environments/environment';
import type { OptionDeltaParts } from '../../../../shared/utils/option-pricing.util';

/** Opción de un grupo de adiciones (tienda en línea). */
export interface EcommerceProductOption {
  id: number;
  name: string;
  /** Decimal en string; solo para mostrar. El servidor recalcula el precio. */
  price_delta: string;
}

/** Grupo de adiciones aplicable a un producto. */
export interface EcommerceProductOptionGroup {
  id: number;
  name: string;
  min_select: number;
  max_select: number;
  is_required: boolean;
  scope: 'per_unit' | 'per_line';
  options: EcommerceProductOption[];
}

/** Selección confirmada por el cliente para una línea del carrito. */
export interface CartOptionSelection {
  option_ids: number[];
  /** Etiquetas "Grupo: Opción" para pintar el carrito. */
  labels: string[];
  /** Delta de precio por unidad (solo visual). */
  delta_unit: number;
  /**
   * Partes per_unit/per_line: el carrito recalcula el delta por unidad con la
   * cantidad real de la línea (mismo reparto que el servidor). Opcional para
   * selecciones guardadas antes de este campo.
   */
  delta_parts?: OptionDeltaParts;
}

/** Red caída (status 0) o error del servidor (5xx); mismo criterio que el POS. */
function isLoadFailure(error: unknown): boolean {
  if (!(error instanceof HttpErrorResponse)) return true;
  return error.status === 0 || error.status >= 500;
}

@Injectable({ providedIn: 'root' })
export class EcommerceProductOptionsService {
  private readonly http = inject(HttpClient);
  private readonly tenant = inject(TenantFacade);
  private readonly api_url = `${environment.apiUrl}/ecommerce/product-options`;

  private headers(): HttpHeaders {
    const storeId = this.tenant.getCurrentDomainConfig()?.store_id;
    return new HttpHeaders({ 'x-store-id': storeId?.toString() || '' });
  }

  private readonly product_ids = signal<ReadonlySet<number>>(new Set<number>());

  /**
   * QUI-1277 — estado de la lista de productos con adiciones. Mientras está
   * `pending` (aún no llega) o `failed` (no se pudo cargar), «Agregar» manda a
   * la ficha del producto, que siempre consulta los grupos: la mesa y el QR ya
   * no envían `option_ids` vacío, así que el servidor no frenaría un grupo
   * obligatorio sin elegir. `idle`: la tienda no ofrece adiciones en línea.
   * `unknown`: nadie lo ha averiguado (páginas públicas de producto, reserva o
   * landing, que no pasan por el layout de la tienda).
   */
  private readonly ids_state = signal<
    'unknown' | 'idle' | 'pending' | 'ready' | 'failed'
  >('unknown');

  /**
   * El producto ofrece adiciones: «agregar rápido» debe abrir su ficha, igual
   * que con variantes, para que el cliente elija. Sin la lista cargada no se
   * sabe, y se trata como si las tuviera.
   */
  hasOptions(productId: number): boolean {
    const state = this.ids_state();
    if (state === 'pending' || state === 'failed') return true;
    return this.product_ids().has(productId);
  }

  /**
   * El producto tiene adiciones o no se puede descartar. Solo es `false` cuando
   * la tienda confirmó que no las ofrece o la lista cargada no lo incluye.
   */
  mayHaveOptions(productId: number): boolean {
    return this.ids_state() === 'unknown' || this.hasOptions(productId);
  }

  /** La tienda aún no confirma si ofrece adiciones en línea. */
  markPending(): void {
    if (this.ids_state() !== 'ready') this.ids_state.set('pending');
  }

  /** La tienda no ofrece adiciones en línea: «Agregar» agrega directo. */
  markNotOffered(): void {
    this.product_ids.set(new Set<number>());
    this.ids_state.set('idle');
  }

  /**
   * Carga qué productos tienen adiciones. Si falla, «Agregar» sigue mandando a
   * la ficha (ver `ids_state`).
   */
  loadProductIds(): Observable<void> {
    this.markPending();
    return this.http
      .get<{ data?: number[] }>(this.api_url, { headers: this.headers() })
      .pipe(
        map((res) => {
          this.product_ids.set(new Set(res?.data ?? []));
          this.ids_state.set('ready');
        }),
        catchError(() => {
          this.ids_state.set('failed');
          return of(undefined);
        }),
      );
  }

  /**
   * Grupos de adiciones del producto. Con el ajuste apagado o un 4xx devuelve
   * [] y la UI se ve igual que sin adiciones. Una falla de red o del servidor
   * se propaga: sin saber los grupos, el producto podría irse sin una opción
   * obligatoria.
   */
  getForProduct(productId: number): Observable<EcommerceProductOptionGroup[]> {
    return this.http
      .get<{ data?: EcommerceProductOptionGroup[] } | EcommerceProductOptionGroup[]>(
        `${this.api_url}/${productId}`,
        { headers: this.headers() },
      )
      .pipe(
        map((res) => {
          const list = Array.isArray(res) ? res : (res?.data ?? []);
          return Array.isArray(list)
            ? list.filter((g) => g?.options?.length)
            : [];
        }),
        catchError((error: unknown) =>
          isLoadFailure(error)
            ? throwError(() => error)
            : of([] as EcommerceProductOptionGroup[]),
        ),
      );
  }
}
