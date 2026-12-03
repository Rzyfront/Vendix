import { Injectable, Injector, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { MonoTypeOperatorFunction, Observable, firstValueFrom, throwError } from 'rxjs';
import { catchError, map, tap } from 'rxjs/operators';
import { environment } from '../../../../../../../environments/environment';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { DialogService, ToastService } from '../../../../../../shared/components';
import {
  ProductionSession,
  ProductionSessionCurrent,
  ProductionSessionPlant,
} from '../interfaces';
import {
  SessionGateKind,
  canProduceWith,
  sessionGateKind,
  sessionGatePrompt,
  SESSION_PLANT_REQUIRED_MESSAGE,
  sessionNeedsPlantPick,
  sessionStartPlantId,
} from '../utils/production-session.util';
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
  // Resolved on demand: only the session rule dialog needs them.
  private readonly injector = inject(Injector);
  private prompting = false;
  private readonly baseUrl = `${environment.apiUrl}/store/production-sessions`;

  private readonly sessionState = signal<ProductionSession | null>(null);
  private readonly loadedState = signal(false);
  private readonly plantsState = signal<ProductionSessionPlant[]>([]);
  private readonly pickedPlantId = signal<number | null>(null);

  /** Open session of the user (active or expired), or null. */
  readonly session = this.sessionState.asReadonly();
  /** True once the server answered at least once (avoids a "no session" flash). */
  readonly loaded = this.loadedState.asReadonly();
  /** Only an active session (open, from today) allows producing. */
  readonly canProduce = computed(() => canProduceWith(this.sessionState()));
  /** Active plants of the store, to choose where the session produces. */
  readonly plants = this.plantsState.asReadonly();
  /**
   * Plant the next start uses: the operator's pick; with one plant, that one;
   * with several and no pick, `null` (QUI-1013 fase 2: never preselected).
   */
  readonly startPlantId = computed(() =>
    sessionStartPlantId(this.plantsState(), this.pickedPlantId()),
  );
  /** 2+ plants and none chosen yet: starting must ask for the plant first. */
  readonly needsPlantPick = computed(() =>
    sessionNeedsPlantPick(this.plantsState(), this.startPlantId()),
  );
  readonly startPlant = computed(
    () => this.plantsState().find((p) => p.id === this.startPlantId()) ?? null,
  );

  /** The operator picks the plant before starting (only asked with 2+ plants). */
  selectPlant(plantId: number | null): void {
    this.pickedPlantId.set(plantId);
  }

  /** Reads the open session of the user and syncs the stopwatch clock. */
  refresh(): Observable<ProductionSession | null> {
    return this.http.get<ApiResponse<ProductionSessionCurrent>>(`${this.baseUrl}/current`).pipe(
      map((res) => res.data),
      tap((current) => {
        this.clock.sync(current.server_now);
        this.sessionState.set(current.session);
        this.plantsState.set(current.plants ?? []);
        this.loadedState.set(true);
      }),
      map((current) => current.session),
      catchError(this.handleError),
    );
  }

  /**
   * Starts the session of the day. Idempotent on the server; with an expired
   * session it closes it first and opens today's. It opens in the chosen
   * plant (with one plant, that one). With several and none chosen it sends
   * nothing and fails with «Elige la planta en la que vas a producir».
   */
  start(): Observable<ProductionSession> {
    if (this.needsPlantPick()) return throwError(() => SESSION_PLANT_REQUIRED_MESSAGE);
    const plantId = this.startPlantId();
    const body = plantId != null ? { plant_id: plantId } : {};
    return this.http.post<ApiResponse<ProductionSession>>(`${this.baseUrl}/start`, body).pipe(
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

  /**
   * Rule of the day: without an active session the server refuses to start or
   * produce (PRODUCTION_SESSION_REQUIRED / _EXPIRED). Piped on every call that
   * starts or produces, before the caller's own error handling: it offers
   * «Iniciar sesión de producción» right there and lets the error through
   * unchanged, so each screen keeps its message and state.
   */
  guard<T>(): MonoTypeOperatorFunction<T> {
    return catchError((error: unknown) => {
      const kind = sessionGateKind(parseApiError(error).errorCode);
      if (kind) void this.promptStart(kind);
      return throwError(() => error);
    });
  }

  /** Asks to start the session of the day; one dialog at a time. */
  async promptStart(kind: SessionGateKind): Promise<boolean> {
    if (this.prompting) return false;
    this.prompting = true;
    const toast = this.injector.get(ToastService);
    try {
      // Mirror the server first: the bar shows the real state behind the dialog.
      const session = await firstValueFrom(this.refresh()).catch(() => this.sessionState());
      if (canProduceWith(session)) {
        toast.info('Tu sesión de producción ya está activa. Vuelve a intentarlo.');
        return true;
      }
      const prompt = sessionGatePrompt(kind, session);
      if (this.needsPlantPick()) {
        // QUI-1013 fase 2: with several plants the operator chooses; the
        // session is never started silently in the default plant.
        await this.injector.get(DialogService).confirm({
          title: prompt.title,
          message: `${prompt.message} Elige la planta en la que vas a producir en la barra «Sesión de producción» y pulsa «Iniciar sesión de producción».`,
          confirmText: 'Entendido',
          cancelText: 'Cerrar',
        });
        return false;
      }
      const plant = this.plants().length > 1 ? this.startPlant() : null;
      const ok = await this.injector.get(DialogService).confirm({
        ...prompt,
        message: plant
          ? `${prompt.message} Se iniciará en la planta «${plant.name}» (puedes cambiarla en la barra de sesión).`
          : prompt.message,
        confirmText: 'Iniciar sesión de producción',
        cancelText: 'Ahora no',
      });
      if (!ok) return false;
      await firstValueFrom(this.start());
      toast.success('Sesión de producción iniciada. Ya puedes continuar.');
      return true;
    } catch (error) {
      toast.error(
        typeof error === 'string' ? error : 'No se pudo iniciar la sesión de producción',
      );
      return false;
    } finally {
      this.prompting = false;
    }
  }

  private handleError = (error: unknown): Observable<never> =>
    throwError(() => parseApiError(error).userMessage);
}
