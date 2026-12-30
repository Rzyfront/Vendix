import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { Observable, map, tap } from 'rxjs';
import { environment } from '../../../../environments/environment';
import {
  LearningAnswerDraft,
  LearningCommentAdminItem,
  LearningCommunitySummary,
  LearningQuestionInboxItem,
} from '../learning-routes.contract';

interface ApiResponse<T> {
  data: T;
}

export interface LearningInboxPage<T> {
  data: T[];
  total: number;
}

export interface LearningInboxFilters {
  /** Una sola pregunta (la del aviso). */
  id?: string;
  status?: string;
  route_id?: number;
  page?: number;
  limit?: number;
}

/** Bandeja de preguntas y comentarios de las rutas. SOLO Súper Admin: trae nombre y tienda. */
@Injectable({ providedIn: 'root' })
export class LearningCommunityAdminService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/superadmin/learning-routes`;

  private readonly _summary = signal<LearningCommunitySummary | null>(null);
  /** El menú y la bandeja muestran el mismo contador. */
  readonly summary = this._summary.asReadonly();

  loadSummary(): Observable<LearningCommunitySummary> {
    return this.http
      .get<ApiResponse<LearningCommunitySummary>>(`${this.url}/questions/summary`)
      .pipe(
        map((response) => response.data),
        tap((summary) => this._summary.set(summary)),
      );
  }

  questions(filters: LearningInboxFilters): Observable<LearningInboxPage<LearningQuestionInboxItem>> {
    return this.page<LearningQuestionInboxItem>('questions', filters);
  }

  comments(filters: LearningInboxFilters): Observable<LearningInboxPage<LearningCommentAdminItem>> {
    return this.page<LearningCommentAdminItem>('comments', filters);
  }

  /** `edit`: corrige una respuesta ya publicada, sin volver a avisar. */
  answer(id: string, answer: string, edit: boolean): Observable<LearningQuestionInboxItem> {
    return this.post(`questions/${id}/answer`, { answer, ...(edit && { edit: true }) });
  }

  /** Solo propone un texto; no guarda ni envía. */
  draft(id: string): Observable<LearningAnswerDraft> {
    return this.post(`questions/${id}/draft`);
  }

  setQuestionHidden(id: string, hidden: boolean): Observable<LearningQuestionInboxItem> {
    return this.post(`questions/${id}/${hidden ? 'hide' : 'show'}`);
  }

  setCommentHidden(id: string, hidden: boolean): Observable<LearningCommentAdminItem> {
    return this.post(`comments/${id}/${hidden ? 'hide' : 'show'}`);
  }

  private page<T>(path: string, filters: LearningInboxFilters): Observable<LearningInboxPage<T>> {
    let params = new HttpParams();
    for (const [key, value] of Object.entries(filters)) {
      if (value !== undefined && value !== '') params = params.set(key, value);
    }
    return this.http
      .get<ApiResponse<T[]> & { meta: { total: number } }>(`${this.url}/${path}`, { params })
      .pipe(map((response) => ({ data: response.data, total: response.meta.total })));
  }

  private post<T>(path: string, body: unknown = {}): Observable<T> {
    return this.http
      .post<ApiResponse<T>>(`${this.url}/${path}`, body)
      .pipe(map((response) => response.data));
  }
}
