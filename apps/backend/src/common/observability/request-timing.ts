import { AsyncLocalStorage } from 'async_hooks';
import { performance } from 'perf_hooks';

/**
 * Tiempo con al menos una operación en curso. Una petición lanza consultas en
 * paralelo: sumarlas daría más que lo que la persona esperó.
 */
export class BusySpan {
  private active = 0;
  private since = 0;
  private accumulated = 0;

  begin(): void {
    if (this.active++ === 0) this.since = performance.now();
  }

  end(): void {
    if (--this.active === 0) this.accumulated += performance.now() - this.since;
  }

  get ms(): number {
    return (
      this.accumulated +
      (this.active > 0 ? performance.now() - this.since : 0)
    );
  }
}

/** En qué se fue el tiempo de una petición. Solo números: ningún dato de nadie. */
export class RequestTiming {
  readonly startedAt = performance.now();
  /** Espera por una conexión libre (o por abrirla). */
  readonly wait = new BusySpan();
  /** Consultas ya enviadas a la base. */
  readonly db = new BusySpan();
  queries = 0;
  newConnections = 0;
}

const storage = new AsyncLocalStorage<RequestTiming>();

export const runWithRequestTiming = <T>(
  timing: RequestTiming,
  run: () => T,
): T => storage.run(timing, run);

export const currentRequestTiming = (): RequestTiming | undefined =>
  storage.getStore();
