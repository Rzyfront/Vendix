import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';
import { environment } from '../../../environments/environment';
import {
  LearningIndustry,
  LearningPublishResult,
  LearningRole,
  LearningRouteDraft,
  LearningRouteDraftInput,
  LearningRouteListItem,
  LearningRouteStatus,
  LearningRouteVersion,
} from './learning-routes.contract';

interface ApiResponse<T> {
  data: T;
}

export interface LearningRouteFilters {
  page?: number;
  limit?: number;
  search?: string;
  status?: LearningRouteStatus;
  industry?: LearningIndustry;
  role?: LearningRole;
}

export interface LearningRoutePage {
  data: LearningRouteListItem[];
  total: number;
}

/**
 * Rutas de aprendizaje en Súper Admin. Un 409 al guardar, publicar o restaurar
 * significa que otra persona guardó después de `revision`.
 */
@Injectable({ providedIn: 'root' })
export class LearningRoutesAdminService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/superadmin/learning-routes`;

  list(filters: LearningRouteFilters = {}): Observable<LearningRoutePage> {
    let params = new HttpParams();
    for (const [key, value] of Object.entries(filters)) {
      if (value !== undefined && value !== '') params = params.set(key, value);
    }
    return this.http
      .get<ApiResponse<LearningRouteListItem[]> & { meta: { total: number } }>(this.url, { params })
      .pipe(map((response) => ({ data: response.data, total: response.meta.total })));
  }

  get(id: number): Observable<LearningRouteDraft> {
    return this.http
      .get<ApiResponse<LearningRouteDraft>>(`${this.url}/${id}`)
      .pipe(map((response) => response.data));
  }

  create(title: string): Observable<LearningRouteDraft> {
    return this.post<LearningRouteDraft>('', { title });
  }

  /** Guarda todo el borrador; el orden de `slides` es el de la ruta. */
  saveDraft(id: number, draft: LearningRouteDraftInput): Observable<LearningRouteDraft> {
    return this.http
      .put<ApiResponse<LearningRouteDraft>>(`${this.url}/${id}/draft`, draft)
      .pipe(map((response) => response.data));
  }

  duplicate(id: number): Observable<LearningRouteDraft> {
    return this.post<LearningRouteDraft>(`/${id}/duplicate`, {});
  }

  publish(id: number, revision: number, note?: string): Observable<LearningPublishResult> {
    return this.post<LearningPublishResult>(`/${id}/publish`, {
      revision,
      ...(note && { note }),
    });
  }

  unpublish(id: number): Observable<LearningRouteDraft> {
    return this.post<LearningRouteDraft>(`/${id}/unpublish`, {});
  }

  versions(id: number): Observable<LearningRouteVersion[]> {
    return this.http
      .get<ApiResponse<LearningRouteVersion[]>>(`${this.url}/${id}/versions`)
      .pipe(map((response) => response.data));
  }

  /** Trae esa versión al borrador; lo que ven las tiendas no cambia. */
  restore(id: number, version: number, revision: number): Observable<LearningRouteDraft> {
    return this.post<LearningRouteDraft>(`/${id}/versions/${version}/restore`, { revision });
  }

  uploadImage(file: File): Observable<{ key: string; url: string | null }> {
    const form = new FormData();
    form.append('file', file);
    return this.post<{ key: string; url: string | null }>('/upload-image', form);
  }

  private post<T>(path: string, body: unknown): Observable<T> {
    return this.http
      .post<ApiResponse<T>>(`${this.url}${path}`, body)
      .pipe(map((response) => response.data));
  }
}
