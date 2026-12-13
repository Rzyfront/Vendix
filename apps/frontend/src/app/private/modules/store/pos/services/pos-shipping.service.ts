import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, of, throwError } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';
import { StoreContextService } from '../../../../../core/services/store-context.service';
import { PosManualShippingQuote, PosShippingMethod, PosShippingOption } from '../models/shipping.model';

/** Delivery coverage hint: single covered municipality locks the address form. */
export interface AddressScope {
  single_municipality: {
    country_code: string;
    state_province: string;
    city: string;
  } | null;
  postal_code_relevant: boolean;
}

@Injectable({
  providedIn: 'root',
})
export class PosShippingService {
  private readonly apiUrl = `${environment.apiUrl}/shipping`;

  constructor(
    private http: HttpClient,
    private storeContextService: StoreContextService,
  ) {}

  /**
   * P1-A r2 — un fallo de la petición se propaga como error: quien llama debe
   * distinguir «la tienda no tiene métodos» (lista vacía) de «no se pudieron
   * cargar» (error con «Reintentar»), nunca pintar un fallo como lista vacía.
   */
  getShippingMethods(): Observable<PosShippingMethod[]> {
    return this.http.get<any>(`${this.apiUrl}/methods`).pipe(
      map((response) => {
        const methods = response.data || response;
        if (Array.isArray(methods)) {
          return methods.filter((m: PosShippingMethod) => m.is_active);
        }
        return [];
      }),
    );
  }

  getAddressScope(): Observable<AddressScope | null> {
    return this.http.get<any>(`${this.apiUrl}/address-scope`).pipe(
      map((response) => (response?.data ?? response ?? null) as AddressScope | null),
      catchError(() => of(null)),
    );
  }

  calculateShipping(
    items: Array<{
      product_id: number;
      quantity: number;
      weight?: number;
      price: number;
    }>,
    address: {
      country_code: string;
      state_province?: string;
      city?: string;
      municipality_code?: string;
      address_line1?: string;
      postal_code?: string;
      latitude?: number;
      longitude?: number;
    },
  ): Observable<PosShippingOption[]> {
    const storeId = this.storeContextService.getStoreIdOrThrow();

    return this.http
      .post<any>(`${this.apiUrl}/calculate?store_id=${storeId}`, {
        items,
        address,
      })
      .pipe(
        map((response) => {
          const options = response.data || response;
          return Array.isArray(options) ? options : [];
        }),
        catchError((error) => throwError(() => error)),
      );
  }

  /** Cotiza la tarifa de recogida en tienda sin exigir dirección ni coordenadas. */
  quotePickupShipping(shippingMethodId: number): Observable<PosShippingOption[]> {
    return this.http
      .post<any>(`${this.apiUrl}/pickup-quote`, {
        shipping_method_id: shippingMethodId,
      })
      .pipe(
        map((response) => {
          const options = response.data || response;
          return Array.isArray(options) ? options : [];
        }),
        catchError((error) => throwError(() => error)),
      );
  }

  quoteManualShipping(
    shippingMethodId: number,
    shippingRateId: number,
    manualShippingPrice: number,
  ): Observable<PosManualShippingQuote> {
    return this.http.post<any>(`${this.apiUrl}/manual-quote`, {
      shipping_method_id: shippingMethodId,
      shipping_rate_id: shippingRateId,
      manual_shipping_price: manualShippingPrice,
    }).pipe(map((response) => response.data || response));
  }
}
