import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, catchError, throwError, map } from 'rxjs';
import { type ImageUse, uploadCompressed } from '../../../../../shared/utils/compress-image';
import { environment } from '../../../../../../environments/environment';
import {
  EcommerceQrCodeResponse,
  EcommerceSettings,
  SettingsResponse,
  UploadImageResponse,
  UpdateEcommerceSettingsDto,
  EcommerceRules,
} from '../interfaces';

@Injectable({ providedIn: 'root' })
export class EcommerceService {
  private readonly apiBaseUrl = `${environment.apiUrl}/store/ecommerce`;

  constructor(private http: HttpClient) {}

  /**
   * Get e-commerce settings
   * Returns response with exists flag to determine mode (setup vs edit)
   */
  getSettings(): Observable<SettingsResponse> {
    return this.http.get<any>(`${this.apiBaseUrl}/settings`).pipe(
      map((response) => this.unwrapResponse<SettingsResponse>(response)),
      catchError(this.handleError),
    );
  }

  /**
   * Get default template (basic or advanced)
   * Used in setup mode to load default configuration
   */
  getTemplate(
    type: 'basic' | 'advanced' = 'basic',
  ): Observable<EcommerceSettings> {
    return this.http.get<any>(`${this.apiBaseUrl}/template/${type}`).pipe(
      map((response) => this.unwrapResponse<EcommerceSettings>(response)),
      catchError(this.handleError),
    );
  }

  /**
   * Upload slider image to S3
   * Returns the uploaded image key and thumbnail key
   */
  uploadSliderImage(
    file: File,
    use: ImageUse = 'banner',
  ): Observable<UploadImageResponse> {
    return uploadCompressed(file, use, (light) => {
      const formData = new FormData();
      formData.append('file', light);

      return this.http
        .post<any>(`${this.apiBaseUrl}/upload-slider-image`, formData)
        .pipe(
          map((response) => this.unwrapResponse<UploadImageResponse>(response)),
          catchError(this.handleError),
        );
    });
  }

  /**
   * Update e-commerce settings
   * Creates or updates the ecommerce configuration in store_settings
   */
  updateSettings(settings: EcommerceSettings): Observable<EcommerceSettings> {
    const payload: UpdateEcommerceSettingsDto = { ecommerce: settings };
    return this.http.patch<any>(`${this.apiBaseUrl}/settings`, payload).pipe(
      map((response) => this.unwrapResponse<EcommerceSettings>(response)),
      catchError(this.handleError),
    );
  }

  /**
   * QUI-1228: changes only the rules it receives; the rest stays as stored.
   * The raw error goes through, for `parseApiError`.
   */
  updateRules(rules: EcommerceRules): Observable<EcommerceSettings> {
    return this.http
      .patch<unknown>(`${this.apiBaseUrl}/rules`, rules)
      .pipe(map((response) => this.unwrapResponse<EcommerceSettings>(response)));
  }

  generateQrCode(): Observable<EcommerceQrCodeResponse> {
    return this.http.post<any>(`${this.apiBaseUrl}/qr`, {}).pipe(
      map((response) => this.unwrapResponse<EcommerceQrCodeResponse>(response)),
      catchError(this.handleError),
    );
  }

  /**
   * Toggle the public availability of the ecommerce store.
   * Persists immediately (independent of the main settings save button).
   */
  setAvailability(payload: {
    store_available: boolean;
    unavailable_message?: string;
  }): Observable<EcommerceSettings> {
    return this.http
      .patch<any>(`${this.apiBaseUrl}/availability`, payload)
      .pipe(
        map((response) => this.unwrapResponse<EcommerceSettings>(response)),
        catchError(this.handleError),
      );
  }

  private unwrapResponse<T>(response: any): T {
    if (response?.success === false) {
      throw new Error(response.message || response.error || 'Unknown error');
    }

    return (response?.data ?? response) as T;
  }

  private handleError(error: any): Observable<never> {
    const message = error.error?.message || error.message || 'Unknown error';
    console.error('EcommerceService error:', error);
    return throwError(() => new Error(message));
  }
}
