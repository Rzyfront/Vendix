import { Injectable, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, tap, map, catchError, of, throwError } from 'rxjs';
import { uploadCompressed } from '../../../../../shared/utils/compress-image';
import { environment } from '../../../../../../environments/environment';
import {
  OrganizationSettings,
  OrganizationBranding,
} from '../../../../../core/models/organization.model';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import { VENDIX_BRAND_COLORS } from '../../../../../core/constants/vendix-brand-colors';

const DEFAULT_ORG_SETTINGS: OrganizationSettings = {
  branding: {
    name: '',
    primary_color: VENDIX_BRAND_COLORS.primary,
    secondary_color: VENDIX_BRAND_COLORS.secondary,
    accent_color: VENDIX_BRAND_COLORS.accent,
    background_color: VENDIX_BRAND_COLORS.background,
    surface_color: VENDIX_BRAND_COLORS.surface,
    text_color: VENDIX_BRAND_COLORS.text,
    text_secondary_color: VENDIX_BRAND_COLORS.textSecondary,
    text_muted_color: VENDIX_BRAND_COLORS.textMuted,
  },
  inventory: {
    mode: 'independent',
    low_stock_alerts_scope: 'location',
    fallback_on_stockout: 'reject',
  },
};

interface OrganizationAssetUploadResult {
  key: string;
  url: string;
  thumbKey?: string;
  thumbUrl?: string;
}

@Injectable({ providedIn: 'root' })
export class OrganizationSettingsService {
  private http = inject(HttpClient);
  private baseUrl = `${environment.apiUrl}/organization/settings`;

  readonly loading = signal(true);
  readonly saving = signal(false);
  readonly settings = signal<OrganizationSettings | null>(null);
  readonly error = signal<string | null>(null);

  getSettings(): Observable<OrganizationSettings> {
    this.loading.set(true);
    this.error.set(null);

    return this.http.get<unknown>(this.baseUrl).pipe(
      map((response) => this.normalizeSettingsResponse(response)),
      tap((settings) => {
        this.settings.set(settings);
        this.loading.set(false);
      }),
      catchError((err) => {
        const message = extractApiErrorMessage(err);
        const fallback = this.mergeWithDefaults({});
        this.loading.set(false);
        this.error.set(message);
        this.settings.set(fallback);
        return of(fallback);
      }),
    );
  }

  saveSettings(
    updates: Partial<OrganizationSettings> & Record<string, any>,
  ): Observable<OrganizationSettings> {
    this.saving.set(true);
    this.error.set(null);

    const payload = this.mergeSettings(this.settings(), updates);

    return this.http.put<unknown>(this.baseUrl, { settings: payload }).pipe(
      map((response) => this.normalizeSettingsResponse(response, payload)),
      tap((updated) => this.settings.set(updated)),
      tap(() => this.saving.set(false)),
      catchError((err) => {
        const message = extractApiErrorMessage(err);
        this.saving.set(false);
        this.error.set(message);
        return throwError(() => err);
      }),
    );
  }

  saveBranding(
    branding: Partial<OrganizationBranding>,
  ): Observable<OrganizationBranding | undefined> {
    return this.saveSettings({ branding } as any).pipe(
      map((settings) => settings.branding),
    );
  }

  uploadOrganizationLogo(
    file: File,
  ): Observable<OrganizationAssetUploadResult> {
    return this.uploadOrganizationAsset(file);
  }

  uploadOrganizationFavicon(
    file: File,
  ): Observable<OrganizationAssetUploadResult> {
    return this.uploadOrganizationAsset(file);
  }

  private uploadOrganizationAsset(
    file: File,
  ): Observable<OrganizationAssetUploadResult> {
    return uploadCompressed(file, 'logo', (light) => {
      const formData = new FormData();
      formData.append('file', light);
      formData.append('entityType', 'logos');
      formData.append('isMainImage', 'true');

      return this.http
        .post<unknown>(`${environment.apiUrl}/upload`, formData)
        .pipe(
          map((response) => this.extractUploadResult(response)),
          catchError((err) => {
            this.error.set(extractApiErrorMessage(err));
            return throwError(() => err);
          }),
        );
    });
  }

  private normalizeSettingsResponse(
    response: unknown,
    fallback?: OrganizationSettings,
  ): OrganizationSettings {
    const candidate = this.extractSettingsCandidate(response) ?? fallback ?? {};
    return this.mergeWithDefaults(candidate);
  }

  private extractSettingsCandidate(
    response: unknown,
  ): Record<string, any> | null {
    if (!response || typeof response !== 'object') return null;

    const raw = response as Record<string, any>;
    const data = raw['data'];

    if (data && typeof data === 'object') {
      const dataRecord = data as Record<string, any>;
      if (
        dataRecord['settings'] &&
        typeof dataRecord['settings'] === 'object'
      ) {
        return dataRecord['settings'];
      }
      return dataRecord;
    }

    if (raw['settings'] && typeof raw['settings'] === 'object') {
      return raw['settings'];
    }

    return raw;
  }

  private extractUploadResult(
    response: unknown,
  ): OrganizationAssetUploadResult {
    const data =
      response && typeof response === 'object'
        ? ((response as Record<string, any>)['data'] ?? response)
        : response;

    return data as OrganizationAssetUploadResult;
  }

  private mergeSettings(
    current: OrganizationSettings | null,
    updates: Record<string, any>,
  ): OrganizationSettings {
    const base = this.mergeWithDefaults(current ?? {});
    const merged = {
      ...base,
      ...updates,
    } as OrganizationSettings & Record<string, any>;

    if (updates['branding']) {
      merged['branding'] = {
        ...base.branding,
        ...updates['branding'],
      };
    }

    if (updates['inventory']) {
      merged['inventory'] = {
        ...base.inventory,
        ...updates['inventory'],
      };
    }

    if (updates['panel_ui']) {
      merged['panel_ui'] = {
        ...(base.panel_ui ?? {}),
        ...updates['panel_ui'],
        ORG_ADMIN: {
          ...(base.panel_ui?.ORG_ADMIN ?? {}),
          ...(updates['panel_ui']?.ORG_ADMIN ?? {}),
        },
      };
    }

    return merged;
  }

  private mergeWithDefaults(data: Record<string, any>): OrganizationSettings {
    return {
      ...DEFAULT_ORG_SETTINGS,
      ...data,
      branding: {
        ...DEFAULT_ORG_SETTINGS.branding,
        ...(data['branding'] ?? {}),
      },
      inventory: data['inventory']
        ? {
            ...DEFAULT_ORG_SETTINGS.inventory!,
            ...data['inventory'],
          }
        : DEFAULT_ORG_SETTINGS.inventory,
    } as OrganizationSettings;
  }
}
