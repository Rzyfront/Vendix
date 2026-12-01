import { Injectable, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, throwError } from 'rxjs';
import { catchError, map, tap } from 'rxjs/operators';
import { environment } from '../../../../../../../environments/environment';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ProductionSession, ProductionSessionCurrent } from '../interfaces';
import { canProduceWith } from '../utils/production-session.util';
import { ProductionClockService } from './production-clock.service';

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
}

/**
 * Production session of the day of the current user, shared by Producción and
 * Planta (`/store/production-sessions`). The session lives on the server: this
 * service only mirrors it in signals, so leaving the page and coming back
 * resumes it with its real elapsed time and consumption.
 *
 * Errors are delivered as a ready-to-show string, like ProductionOrdersService.
 */
@Injectable({ providedIn: 'root' })
export class ProductionSessionService {
  private readonly http = inject(HttpClient);
  private readonly clock = inject(ProductionClockService);
  private readonly baseUrl = `${environment.apiUrl}/store/production-sessions`;

  private readonly sessionState = signal<ProductionSession | null>(null);
  private readonly loadedState = signal(false);

  /** Open session of the user (active or expired), or null. */
  readonly session = this.sessionState.asReadonly();
  /** True once the server answered at least once (avoids a "no session" flash). */
  readonly loaded = this.loadedState.asReadonly();
  /** Only an active session (open, from today) allows producing. */
  readonly canProduce = computed(() => canProduceWith(this.sessionState()));

  /** Reads the open session of the user and syncs the stopwatch clock. */
  refresh(): Observable<ProductionSession | null> {
    return this.http.get<ApiResponse<ProductionSessionCurrent>>(`${this.baseUrl}/current`).pipe(
      map((res) => res.data),
      tap((current) => {
        this.clock.sync(current.server_now);
        this.sessionState.set(current.session);
        this.loadedState.set(true);
      }),
      map((current) => current.session),
      catchError(this.handleError),
    );
  }

  /**
   * Starts the session of the day. Idempotent on the server; with an expired
   * session it closes it first and opens today's.
   */
  start(): Observable<ProductionSession> {
    return this.http.post<ApiResponse<ProductionSession>>(`${this.baseUrl}/start`, {}).pipe(
      map((res) => res.data),
      tap((session) => {
        this.sessionState.set(session);
        this.loadedState.set(true);
      }),
      catchError(this.handleError),
    );
  }

  /** «Finalizar día»: closes the session and returns it with its frozen summary. */
  close(sessionId: number, closingNotes?: string): Observable<ProductionSession> {
    const body = closingNotes ? { closing_notes: closingNotes } : {};
    return this.http
      .post<ApiResponse<ProductionSession>>(`${this.baseUrl}/${sessionId}/close`, body)
      .pipe(
        map((res) => res.data),
        tap(() => this.sessionState.set(null)),
        catchError(this.handleError),
      );
  }

  private handleError = (error: unknown): Observable<never> =>
    throwError(() => parseApiError(error).userMessage);
}
