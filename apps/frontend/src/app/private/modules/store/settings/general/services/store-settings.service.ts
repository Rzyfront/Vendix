import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, of, throwError } from 'rxjs';
import { map, catchError, tap, finalize, shareReplay } from 'rxjs/operators';
import { uploadCompressed } from '../../../../../../shared/utils/compress-image';
import { environment } from '../../../../../../../environments/environment';
import { Store } from '@ngrx/store';
import {
  ApiResponse,
  StoreSettings,
} from '../../../../../../core/models/store-settings.interface';
import * as AuthActions from '../../../../../../core/store/auth/auth.actions';
import { CurrencyFormatService } from '../../../../../../shared/pipes';
import { StoreSlugAvailability } from '../../../../../../shared/utils/store-slug-availability.validator';

export type StoreFiscalNitType =
  | 'NIT'
  | 'CC'
  | 'CE'
  | 'TI'
  | 'PP'
  | 'NIT_EXTRANJERIA';

export interface StoreFiscalData {
  legal_name?: string | null;
  tax_id?: string | null;
  tax_id_dv?: string | null;
  nit?: string | null;
  nit_dv?: string | null;
  nit_type?: StoreFiscalNitType | null;
  person_type?: 'NATURAL' | 'JURIDICA' | null;
  [key: string]: unknown;
}

export interface StoreFiscalDataRequestOptions {
  scope?: 'store' | 'organization';
  store_id?: number | null;
}

export interface StoreSettingsRequestOptions {
  forceRefresh?: boolean;
  /** `false`: a failed read is an error, never the cached copy. For reads that are saved back. */
  allowStale?: boolean;
}

@Injectable({
  providedIn: 'root',
})
export class StoreSettingsService {
  private http = inject(HttpClient);
  private store = inject(Store);
  private currencyFormatService = inject(CurrencyFormatService);
  private readonly api_base_url = `${environment.apiUrl}/store`;
  private readonly settings_cache_ttl_ms = 60 * 1000;
  private settings_cache: ApiResponse<StoreSettings> | null = null;
  private settings_cache_time = 0;
  private settings_request$?: Observable<ApiResponse<StoreSettings>>;

  getSettings(
    options: StoreSettingsRequestOptions = {},
  ): Observable<ApiResponse<StoreSettings>> {
    const now = Date.now();
    if (
      !options.forceRefresh &&
      this.settings_cache &&
      now - this.settings_cache_time < this.settings_cache_ttl_ms
    ) {
      return of(this.settings_cache);
    }

    if (!options.forceRefresh && this.settings_request$) {
      return this.settings_request$;
    }

    const fresh$ = this.http
      .get<ApiResponse<StoreSettings>>(`${this.api_base_url}/settings`)
      .pipe(
        map((response) => response || { success: true, data: null }),
        tap((response) => {
          this.cacheSettingsResponse(response);
          this.publishStoreSettings(response);
        }),
      );
    // Not shared: who accepts the cached copy must not get this error.
    if (options.allowStale === false) {
      return fresh$.pipe(catchError(this.handleError));
    }

    const request$ = fresh$.pipe(
      catchError((error) => this.handleSettingsReadError(error)),
      finalize(() => {
        if (this.settings_request$ === request$) {
          this.settings_request$ = undefined;
        }
      }),
      shareReplay({ bufferSize: 1, refCount: false }),
    );

    this.settings_request$ = request$;
    return request$;
  }

  saveSettingsNow(
    settings: Partial<StoreSettings>,
  ): Observable<ApiResponse<StoreSettings>> {
    return this.update_settings_api(settings);
  }

  /**
   * QUI-1003 — live slug availability for Configuración → General. The backend
   * excludes the current store, so its own slug answers available.
   */
  checkSlugAvailability(slug: string): Observable<StoreSlugAvailability> {
    return this.http
      .get<ApiResponse<StoreSlugAvailability>>(
        `${this.api_base_url}/settings/slug-availability`,
        { params: new HttpParams().set('slug', slug) },
      )
      .pipe(map((res) => res.data));
  }

  resetToDefault(): Observable<ApiResponse<StoreSettings>> {
    return this.http
      .post<
        ApiResponse<StoreSettings>
      >(`${this.api_base_url}/settings/reset`, {})
      .pipe(
        map((response) => response || { success: true, data: null }),
        tap((response) => {
          this.cacheSettingsResponse(response);
          this.publishStoreSettings(response);
        }),
        catchError(this.handleError),
      );
  }

  getFiscalData(
    options?: StoreFiscalDataRequestOptions,
  ): Observable<ApiResponse<StoreFiscalData>> {
    return this.http
      .get<
        ApiResponse<StoreFiscalData> | { fiscal_data?: StoreFiscalData }
      >(this.fiscalDataUrl(options))
      .pipe(
        map((response) => this.mapFiscalDataResponse(response)),
        catchError(this.handleError),
      );
  }

  updateFiscalData(
    dto: Partial<StoreFiscalData>,
    options?: StoreFiscalDataRequestOptions,
  ): Observable<ApiResponse<StoreFiscalData>> {
    return this.http
      .patch<
        ApiResponse<StoreFiscalData> | { fiscal_data?: StoreFiscalData }
      >(this.fiscalDataUrl(options), dto)
      .pipe(
        map((response) => this.mapFiscalDataResponse(response)),
        catchError(this.handleError),
      );
  }

  getSystemTemplates(): Observable<ApiResponse<any[]>> {
    return this.http
      .get<ApiResponse<any[]>>(`${this.api_base_url}/settings/templates`)
      .pipe(
        map((response) => response || { success: true, data: [] }),
        catchError(this.handleError),
      );
  }

  applyTemplate(template_name: string): Observable<ApiResponse<StoreSettings>> {
    return this.http
      .post<
        ApiResponse<StoreSettings>
      >(`${this.api_base_url}/settings/apply-template`, { template_name })
      .pipe(
        map((response) => response || { success: true, data: null }),
        tap((response) => {
          this.cacheSettingsResponse(response);
          this.publishStoreSettings(response);
        }),
        catchError(this.handleError),
      );
  }

  uploadStoreLogo(
    file: File,
  ): Observable<{
    key: string;
    url: string;
    thumbKey?: string;
    thumbUrl?: string;
  }> {
    return uploadCompressed(file, 'logo', (light) => {
      const formData = new FormData();
      formData.append('file', light);
      formData.append('entityType', 'store_logos');

      return this.http.post<any>(`${environment.apiUrl}/upload`, formData).pipe(
        map((response) => response.data ?? response),
        catchError(this.handleError),
      );
    });
  }

  uploadStoreFavicon(file: File): Observable<{ key: string; url: string }> {
    return uploadCompressed(file, 'logo', (light) => {
      const formData = new FormData();
      formData.append('file', light);
      formData.append('entityType', 'store_favicons');

      return this.http.post<any>(`${environment.apiUrl}/upload`, formData).pipe(
        map((response) => response.data ?? response),
        catchError(this.handleError),
      );
    });
  }

  /**
   * Obtiene el estado de validación del horario del POS
   * Incluye información sobre si el usuario es admin
   */
  getScheduleStatus(): Observable<
    ApiResponse<{
      isWithinBusinessHours: boolean;
      currentDay: string;
      currentTime: string;
      openTime?: string;
      closeTime?: string;
      nextOpenTime?: string;
      message?: string;
      isAdmin: boolean;
      canBypass: boolean;
    }>
  > {
    return this.http
      .get<ApiResponse<any>>(`${this.api_base_url}/settings/schedule-status`)
      .pipe(
        map((response) => response || { success: true, data: null }),
        catchError(this.handleError),
      );
  }

  private update_settings_api(
    settings: Partial<StoreSettings>,
  ): Observable<ApiResponse<StoreSettings>> {
    return this.http
      .patch<
        ApiResponse<StoreSettings>
      >(`${this.api_base_url}/settings`, settings)
      .pipe(
        map((response) => response || { success: true, data: null }),
        tap((response) => {
          this.cacheSettingsResponse(response);

          const store_settings = response?.data;
          if (!store_settings) return;

          this.store.dispatch(
            AuthActions.updateStoreSettingsSuccess({ store_settings }),
          );
          this.syncCurrencyFromSettings(store_settings);
        }),
        catchError(this.handleError),
      );
  }

  private cacheSettingsResponse(response: ApiResponse<StoreSettings>): void {
    this.settings_cache = response;
    this.settings_cache_time = Date.now();
  }

  private publishStoreSettings(response: ApiResponse<StoreSettings>): void {
    const store_settings = response?.data;
    if (!store_settings) return;

    this.store.dispatch(AuthActions.updateStoreSettings({ store_settings }));
    this.syncCurrencyFromSettings(store_settings);
  }

  private syncCurrencyFromSettings(store_settings: StoreSettings): void {
    const currencyCode = store_settings.general?.currency;
    if (!currencyCode) return;

    void this.currencyFormatService.loadCurrencyForCode(currencyCode);
  }

  private handleSettingsReadError(
    error: any,
  ): Observable<ApiResponse<StoreSettings>> {
    if (this.settings_cache) {
      console.warn(
        'StoreSettingsService: using cached settings after read error',
        error,
      );
      return of(this.settings_cache);
    }

    return this.handleError(error);
  }

  private fiscalDataUrl(options?: StoreFiscalDataRequestOptions): string {
    const scope = options?.scope ?? 'store';
    const baseUrl =
      scope === 'organization'
        ? `${environment.apiUrl}/organization`
        : this.api_base_url;
    const storeId = options?.store_id;
    const query =
      scope === 'organization' && storeId != null ? `?store_id=${storeId}` : '';

    return `${baseUrl}/settings/fiscal-data${query}`;
  }

  private mapFiscalDataResponse(
    response: ApiResponse<StoreFiscalData> | { fiscal_data?: StoreFiscalData },
  ): ApiResponse<StoreFiscalData> {
    const payload = (response as any)?.data ?? response;
    const fiscalData =
      payload?.fiscal_data ?? payload?.settings?.fiscal_data ?? payload ?? {};

    return {
      success: (response as any)?.success ?? true,
      message: (response as any)?.message,
      data: fiscalData as StoreFiscalData,
    };
  }

  /**
   * QUI-560: re-lanza el error CRUDO.
   *
   * Antes aplanaba el `HttpErrorResponse` a `new Error(message)`. Eso descartaba
   * el cuerpo JSON del backend, así que `parseApiError` — que hace
   * `body = error?.error ?? error` y lee `body.error_code` — recibía un Error
   * pelado y devolvía SIEMPRE `DEFAULT_ERROR_MESSAGE`: el backend respondía
   * `409 CASH_REGISTER_DISABLE_001`, la copy existía en `error-messages.ts`, y
   * el usuario igual veía "ocurrió un error inesperado".
   *
   * Los consumidores NO deben leer `.message` de este error: es el devMessage
   * del backend (o, con el error crudo, el texto técnico de Angular), y el
   * contrato de `error-messages.ts` es que eso nunca se muestra al usuario.
   * Para texto de UI, usar `parseApiError(error).userMessage`.
   */
  private handleError(error: any): Observable<never> {
    console.error('StoreSettingsService error:', error);
    return throwError(() => error);
  }
}
