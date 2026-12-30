import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../environments/environment';
import {
  LearningComment,
  LearningCommunity,
  LearningQuestion,
  LearningRatingSummary,
} from '../learning-routes.contract';

interface ApiResponse<T> {
  data: T;
}

/** Estrellas, comentarios y preguntas de una ruta en la tienda. La persona sale de la sesión. */
@Injectable({ providedIn: 'root' })
export class LearningCommunityService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/help/learning-routes`;

  /** `cursor`: el `next_cursor` de la respuesta anterior, para más comentarios. */
  get(routeId: number, cursor?: string): Observable<LearningCommunity> {
    const params = cursor ? new HttpParams().set('cursor', cursor) : undefined;
    return this.http
      .get<ApiResponse<LearningCommunity>>(`${this.url}/${routeId}/community`, { params })
      .pipe(map((response) => response.data));
  }

  rate(routeId: number, stars: number): Observable<LearningRatingSummary> {
    return this.http
      .put<ApiResponse<LearningRatingSummary>>(`${this.url}/${routeId}/rating`, { stars })
      .pipe(map((response) => response.data));
  }

  comment(routeId: number, body: string): Observable<LearningComment> {
    return this.http
      .post<ApiResponse<LearningComment>>(`${this.url}/${routeId}/comments`, { body })
      .pipe(map((response) => response.data));
  }

  removeComment(routeId: number, id: string): Observable<void> {
    return this.http
      .delete<ApiResponse<null>>(`${this.url}/${routeId}/comments/${id}`)
      .pipe(map(() => undefined));
  }

  ask(routeId: number, body: string, slideKey: string | null): Observable<LearningQuestion> {
    return this.http
      .post<ApiResponse<LearningQuestion>>(`${this.url}/${routeId}/questions`, {
        body,
        ...(slideKey && { slide_key: slideKey }),
      })
      .pipe(map((response) => response.data));
  }
}
