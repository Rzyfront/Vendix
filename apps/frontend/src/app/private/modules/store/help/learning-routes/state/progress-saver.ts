import { HttpErrorResponse } from '@angular/common/http';
import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import type { Observable } from 'rxjs';
import type { LearningProgressInput } from '../../../../../../shared/learning-routes/learning-routes.contract';
import { LearningRoutesService } from '../../../../../../shared/learning-routes/learning-routes.service';
import type { LearningProgressPayload } from '../../learning-paths/models/learning-path.model';
import { LearningPathsService } from '../../learning-paths/services/learning-paths.service';

type Job =
  | { source: 'slides'; route: number; input: LearningProgressInput }
  | { source: 'videos'; input: LearningProgressPayload };

const RETRY_MS = 8000;

const keyOf = (job: Job): string =>
  job.source === 'slides' ? `route-${job.route}` : `video-${job.input.video_id}`;

/** Lo más nuevo manda, sin perder que ya se había terminado. */
function merge(older: Job | undefined, newer: Job): Job {
  if (older?.source === 'slides' && newer.source === 'slides' && older.input.finished)
    return { ...newer, input: { ...newer.input, finished: true } };
  if (older?.source === 'videos' && newer.source === 'videos')
    return {
      ...newer,
      input: {
        ...newer.input,
        seconds_watched: Math.max(older.input.seconds_watched, newer.input.seconds_watched),
        ...((older.input.completed || newer.input.completed) && { completed: true }),
      },
    };
  return newer;
}

/** Un error que no se arregla repitiendo: la ruta se retiró o el dato no es válido. */
const isFinal = (error: unknown): boolean =>
  error instanceof HttpErrorResponse &&
  error.status >= 400 &&
  error.status < 500 &&
  ![401, 408, 429].includes(error.status);

/** La tienda no puede guardar por su suscripción o su plan. */
export const isSubscriptionRefusal = (error: unknown): boolean =>
  error instanceof HttpErrorResponse &&
  /^(SUBSCRIPTION|PLAN|TRIAL)_/.test(String(error.error?.error_code ?? ''));

/**
 * Guarda el avance sin que la persona lo note: un envío a la vez, siempre el más
 * nuevo, y lo que falla se reintenta mientras el visor siga abierto. Al salir manda
 * lo pendiente con `keepalive`, que termina aunque la página se cierre.
 */
@Injectable()
export class ProgressSaver {
  private readonly routes = inject(LearningRoutesService);
  private readonly paths = inject(LearningPathsService);

  private readonly queue = new Map<string, Job>();
  /** Lo que va en camino, con su turno. */
  private current: { key: string; job: Job } | null = null;
  private closed = false;
  private retry: ReturnType<typeof setTimeout> | null = null;

  /** El último intento falló y se va a repetir. */
  readonly failing = signal(false);
  /**
   * La suscripción no deja guardar. Cada intento abre la ventana de pago, así que se
   * deja de enviar hasta volver a abrir el visor.
   */
  readonly refused = signal(false);

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.flush(true);
      this.closed = true;
      if (this.retry) clearTimeout(this.retry);
    });
  }

  saveRoute(route: number, input: LearningProgressInput, leaving = false): void {
    this.push({ source: 'slides', route, input }, leaving);
  }

  saveVideo(input: LearningProgressPayload, leaving = false): void {
    this.push({ source: 'videos', input }, leaving);
  }

  /**
   * `leaving`: manda todo ya, sin esperar turno. Lo que iba en camino se repite,
   * porque el navegador lo cancela al cerrar; guardarlo dos veces da lo mismo.
   */
  flush(leaving = false): void {
    if (leaving) {
      if (this.current) this.requeue(this.current.key, this.current.job);
      for (const [key, job] of [...this.queue]) this.send(key, job, true);
      return;
    }
    const next = this.queue.entries().next().value;
    if (!next || this.current || this.closed) return;
    this.current = { key: next[0], job: next[1] };
    this.send(next[0], next[1], false);
  }

  private push(job: Job, leaving: boolean): void {
    if (this.refused()) return;
    const key = keyOf(job);
    this.queue.set(key, merge(this.queue.get(key), job));
    if (leaving || !this.retry) this.flush(leaving);
  }

  /** Vuelve a la fila sin pisar algo más nuevo. */
  private requeue(key: string, job: Job): void {
    const newer = this.queue.get(key);
    this.queue.set(key, newer ? merge(job, newer) : job);
  }

  private send(key: string, job: Job, leaving: boolean): void {
    this.queue.delete(key);
    const done = () => {
      if (!leaving) this.current = null;
    };
    // Sin atarlo a la vida del visor: salir no debe cancelar lo que se guarda.
    this.request(job, leaving).subscribe({
      next: () => {
        done();
        this.failing.set(false);
        this.flush();
      },
      error: (error: unknown) => {
        done();
        if (this.closed || this.refused()) return;
        if (isSubscriptionRefusal(error)) {
          this.refused.set(true);
          this.failing.set(false);
          this.queue.clear();
          return;
        }
        if (isFinal(error)) {
          this.failing.set(false);
          this.flush();
          return;
        }
        this.requeue(key, job);
        this.failing.set(true);
        this.retry ??= setTimeout(() => {
          this.retry = null;
          this.flush();
        }, RETRY_MS);
      },
    });
  }

  private request(job: Job, leaving: boolean): Observable<unknown> {
    return job.source === 'slides'
      ? this.routes.saveProgress(job.route, job.input, leaving)
      : this.paths.saveProgress(job.input, leaving);
  }
}
