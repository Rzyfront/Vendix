import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';
import { environment } from '../../../environments/environment';
import {
  LearningExamInput,
  LearningExamReply,
  LearningProgress,
  LearningProgressInput,
  LearningRouteList,
  LearningRouteView,
} from './learning-routes.contract';

interface ApiResponse<T> {
  data: T;
}

/** Ayuda › Rutas de aprendizaje en la tienda. La persona y la tienda salen de la sesión. */
@Injectable({ providedIn: 'root' })
export class LearningRoutesService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/help/learning-routes`;

  list(): Observable<LearningRouteList> {
    return this.http
      .get<ApiResponse<LearningRouteList>>(this.url)
      .pipe(map((response) => response.data));
  }

  get(id: number): Observable<LearningRouteView> {
    return this.http
      .get<ApiResponse<LearningRouteView>>(`${this.url}/${id}`)
      .pipe(map((response) => response.data));
  }

  saveProgress(id: number, progress: LearningProgressInput): Observable<LearningProgress> {
    return this.http
      .put<ApiResponse<LearningProgress>>(`${this.url}/${id}/progress`, progress)
      .pipe(map((response) => response.data));
  }

  /** Manda todas las respuestas que lleva; con la última se guarda el resultado. */
  answerExam(id: number, exam: LearningExamInput): Observable<LearningExamReply> {
    return this.http
      .post<ApiResponse<LearningExamReply>>(`${this.url}/${id}/exam`, exam)
      .pipe(map((response) => response.data));
  }
}
