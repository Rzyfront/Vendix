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

/**
 * Forma de una consulta: qué tablas toca y cómo filtra, sin las columnas que
 * trae y sin ningún valor. Prisma ya manda los valores aparte (`$1`), pero una
 * consulta escrita a mano podría llevarlos dentro.
 */
export function queryShape(sql: string, max = 180): string {
  const shape = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/'(?:[^']|'')*'/g, '?')
    .replace(/"public"\./g, '')
    .replace(/"/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^SELECT .*? FROM /i, 'SELECT … FROM ')
    .replace(/^(UPDATE \S+) SET .*? WHERE /i, '$1 SET … WHERE ')
    .replace(/^(INSERT INTO \S+) .*$/i, '$1 …')
    .replace(/\$\d+(?:\s*,\s*\$\d+)+/g, '…')
    .replace(/(?<![\w$])\d+(?:\.\d+)?/g, '?');
  return shape.length > max ? `${shape.slice(0, max - 1)}…` : shape;
}

/** En qué se fue el tiempo de una petición: ningún dato de nadie. */
export class RequestTiming {
  readonly startedAt = performance.now();
  /** Espera por una conexión libre (o por abrirla). */
  readonly wait = new BusySpan();
  /** Consultas ya enviadas a la base. */
  readonly db = new BusySpan();
  queries = 0;
  newConnections = 0;
  private slowest?: { ms: number; sql: string };

  /** Se queda con la consulta que más tardó (QUI-1439). */
  noteQuery(sql: string, ms: number): void {
    if (!this.slowest || ms > this.slowest.ms) this.slowest = { ms, sql };
  }

  /** La consulta que más tardó, sin valores. */
  get slowestQuery(): { ms: number; shape: string } | undefined {
    return (
      this.slowest && {
        ms: Math.round(this.slowest.ms),
        shape: queryShape(this.slowest.sql),
      }
    );
  }
}

const storage = new AsyncLocalStorage<RequestTiming>();

export const runWithRequestTiming = <T>(
  timing: RequestTiming,
  run: () => T,
): T => storage.run(timing, run);

export const currentRequestTiming = (): RequestTiming | undefined =>
  storage.getStore();
