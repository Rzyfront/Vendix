import { Injectable, inject } from '@angular/core';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';

/**
 * QUI-1527 — opciones de «Ordenar por». Sin elegir vale `price_asc`
 * (QUI-1535); `featured` es el orden que tenía el POS antes de ese cambio.
 */
export const POS_PRODUCT_SORT_OPTIONS = [
  { value: 'price_asc', label: 'Menor precio primero' },
  { value: 'price_desc', label: 'Mayor precio primero' },
  { value: 'name_asc', label: 'Alfabético A–Z' },
  { value: 'name_desc', label: 'Alfabético Z–A' },
  { value: 'featured', label: 'Destacados y más vendidos' },
  { value: 'best_selling', label: 'Más vendidos' },
  { value: 'newest', label: 'Más recientes' },
] as const;

export type PosProductSortChoice =
  (typeof POS_PRODUCT_SORT_OPTIONS)[number]['value'];
/** Lo que entiende `GET /store/products?sort_by=`. */
export type PosProductSort = Exclude<PosProductSortChoice, 'featured'>;

export const DEFAULT_POS_PRODUCT_SORT: PosProductSortChoice = 'price_asc';

const PREFERENCE_KEY = 'pos_product_sort';
const CACHE_PREFIX = 'vendix:pos-product-sort';

/** Un valor desconocido o ausente (o el antiguo «Por defecto», `''`) vale el orden por defecto. */
export function toPosProductSort(raw: unknown): PosProductSortChoice {
  return (
    POS_PRODUCT_SORT_OPTIONS.find((option) => option.value === raw)?.value ??
    DEFAULT_POS_PRODUCT_SORT
  );
}

/**
 * Orden de los productos del POS, recordado por usuario. Mismo patrón que
 * `AgendaCancelledPreferenceService`: manda
 * `user_settings.config.preferences.pos_product_sort` (`PUT /auth/settings`
 * REEMPLAZA `config`: se guarda mezclando sobre el vigente). La copia local va
 * por persona: en una caja compartida, cada cajero conserva la suya.
 */
@Injectable({ providedIn: 'root' })
export class PosProductSortPreferenceService {
  private readonly authFacade = inject(AuthFacade);

  read(): PosProductSortChoice {
    const saved =
      this.authFacade.userSettings()?.config?.preferences?.[PREFERENCE_KEY];
    if (typeof saved === 'string') return toPosProductSort(saved);
    const key = this.cacheKey();
    if (!key) return DEFAULT_POS_PRODUCT_SORT;
    try {
      return toPosProductSort(localStorage.getItem(key));
    } catch {
      return DEFAULT_POS_PRODUCT_SORT;
    }
  }

  save(sort: PosProductSortChoice): void {
    const key = this.cacheKey();
    if (!key) return;
    try {
      localStorage.setItem(key, sort);
    } catch {
      // Sin almacenamiento local: la preferencia igual viaja al servidor.
    }
    const config = this.authFacade.userSettings()?.config ?? {};
    this.authFacade.updateUserSettings(
      {
        config: {
          ...config,
          preferences: { ...(config.preferences ?? {}), [PREFERENCE_KEY]: sort },
        },
      },
      { silent: true },
    );
  }

  private cacheKey(): string | null {
    const userId = this.authFacade.userId();
    return userId ? `${CACHE_PREFIX}:${userId}` : null;
  }
}
