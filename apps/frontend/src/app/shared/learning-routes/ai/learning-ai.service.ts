import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map, switchMap } from 'rxjs';
import { environment } from '../../../../environments/environment';
import { pollAsyncJob } from '../../../core/utils/async-job-poll.util';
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

/** IA de las rutas en Súper Admin. Nada de aquí guarda ni publica la ruta. */
@Injectable({ providedIn: 'root' })
export class LearningAiService {
  private readonly http = inject(HttpClient);

  /** Corre aparte en el servidor: aquí se espera hasta que esté lista. */
  propose(routeId: number, request: LearningAiRequest): Observable<LearningAiProposal> {
    const url = `${this.url(routeId)}/propose`;
    return this.http.post<ApiResponse<{ job_id: string }>>(url, request).pipe(
      switchMap(({ data }) =>
        pollAsyncJob<LearningAiJob>(
          () =>
            this.http.get<ApiResponse<LearningAiJob>>(`${url}/${data.job_id}`).pipe(
              map(({ data: job }) => ({
                status: job.status === 'pending' ? ('active' as const) : ('completed' as const),
                result: job,
              })),
            ),
          { backoff: { steps: [1_500, 2_500] }, timeoutMs: 8 * 60_000 },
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

  media(routeId: number): Observable<LearningMediaJob[]> {
    return this.http
      .get<ApiResponse<LearningMediaJob[]>>(`${this.url(routeId)}/media`)
      .pipe(map((response) => response.data));
  }

  private url(routeId: number): string {
    return `${environment.apiUrl}/superadmin/learning-routes/${routeId}/ai`;
  }
}
