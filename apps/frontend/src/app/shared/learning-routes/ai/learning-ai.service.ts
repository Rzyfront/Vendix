import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, TimeoutError, catchError, map, switchMap, throwError } from 'rxjs';
import { environment } from '../../../../environments/environment';
import {
  isTransientHttpError,
  pollAsyncJob,
  retryTransientWithBackoff,
} from '../../../core/utils/async-job-poll.util';
import type {
  LearningAiJob,
  LearningAiProposal,
  LearningAiRequest,
  LearningMediaJob,
  LearningMediaRequest,
} from '../learning-routes.contract';

interface ApiResponse<T> {
  data: T;
}

/** Vex no pudo proponer. `message` es la frase para la persona. */
export class LearningProposalError extends Error {}

/** Se dejó de saber de un pedido que sigue en el servidor: se retoma, no se repite. */
export class LearningProposalPending extends Error {
  constructor(readonly jobId: string) {
    super();
  }
}

/** IA de las rutas en Súper Admin. Nada de aquí guarda ni publica la ruta. */
@Injectable({ providedIn: 'root' })
export class LearningAiService {
  private readonly http = inject(HttpClient);

  /** Corre aparte en el servidor: aquí se espera hasta que esté lista. */
  propose(routeId: number, request: LearningAiRequest): Observable<LearningAiProposal> {
    const url = `${this.url(routeId)}/propose`;
    return this.http.post<ApiResponse<{ job_id: string }>>(url, request).pipe(
      switchMap(({ data }) => this.follow(routeId, data.job_id)),
    );
  }

  /** Espera una propuesta ya pedida. Un corte breve se reintenta: preguntar no cuesta. */
  follow(routeId: number, jobId: string): Observable<LearningAiProposal> {
    return pollAsyncJob<LearningAiJob>(
      () =>
        this.http.get<ApiResponse<LearningAiJob>>(`${this.url(routeId)}/propose/${jobId}`).pipe(
          retryTransientWithBackoff(),
          map(({ data: job }) => ({
            status: job.status === 'pending' ? ('active' as const) : ('completed' as const),
            result: job,
          })),
        ),
      { backoff: { steps: [1_500, 2_500] }, timeoutMs: 8 * 60_000 },
    ).pipe(
      catchError((error: unknown) =>
        throwError(() =>
          error instanceof TimeoutError || isTransientHttpError(error)
            ? new LearningProposalPending(jobId)
            : error,
        ),
      ),
      map(({ result }) => {
        if (!result?.proposal) throw new LearningProposalError(result?.error ?? '');
        return result.proposal;
      }),
    );
  }

  requestMedia(routeId: number, items: LearningMediaRequest[]): Observable<LearningMediaJob[]> {
    return this.http
      .post<ApiResponse<LearningMediaJob[]>>(`${this.url(routeId)}/media`, items)
      .pipe(map((response) => response.data));
  }

  /** La imagen que se está creando ya no se pone sola en esa diapositiva. */
  releaseImage(routeId: number, slideKey: string): Observable<unknown> {
    return this.http
      .delete(`${this.url(routeId)}/media/${slideKey}/image`)
      .pipe(retryTransientWithBackoff());
  }

  media(routeId: number): Observable<LearningMediaJob[]> {
    return this.http
      .get<ApiResponse<LearningMediaJob[]>>(`${this.url(routeId)}/media`)
      .pipe(map((response) => response.data));
  }

  private url(routeId: number): string {
    return `${environment.apiUrl}/superadmin/learning-routes/${routeId}/ai`;
  }
}
