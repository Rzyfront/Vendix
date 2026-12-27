import type { NextFunction, Request, Response } from 'express';
import { performance } from 'perf_hooks';
import { RequestTiming, runWithRequestTiming } from './request-timing';
import { runtimePauses } from './runtime-pauses';

/** Desde aquí una respuesta se nota: es la meta del 5 % más lento (QUI-1396). */
export const SLOW_REQUEST_MS = 400;
const MAX_SLOW_REQUESTS = 100;
/** Para entonces el temporizador de pausas ya cerró la que estaba en curso. */
export const PAUSES_SETTLE_MS = 100;

export interface SlowRequest {
  timestamp: string;
  method: string;
  /** Patrón de la ruta (`/api/store/orders/:id`), nunca la dirección con ids. */
  path: string;
  statusCode: number;
  totalMs: number;
  waitMs: number;
  dbMs: number;
  loopMs: number;
  gcMs: number;
  queries: number;
  newConnections: number;
  /** La consulta que más tardó, sin valores (QUI-1439). */
  slowestQuery?: string;
  slowestQueryMs?: number;
  /** Otras peticiones que se estaban atendiendo al terminar esta. */
  concurrent: number;
  /** La conexión se cerró antes de entregar la respuesta. */
  aborted: boolean;
}

interface Stored {
  request: Omit<SlowRequest, 'loopMs' | 'gcMs'>;
  from: number;
  to: number;
  pauses?: Pick<SlowRequest, 'loopMs' | 'gcMs'>;
}

const stored: Stored[] = [];
let inFlight = 0;

// Una respuesta en vivo abandonada puede no haber escrito aún sus cabeceras:
// solo ahí cuenta lo que se pidió. Las IA conectadas aceptan los dos formatos y
// reciben una respuesta normal.
const isLive = (req: Request, res: Response): boolean => {
  const type = String(res.getHeader('content-type') ?? '');
  if (type) return type.startsWith('text/event-stream');
  const accept = String(req.headers?.accept ?? '');
  return accept.includes('text/event-stream') && !accept.includes('application/json');
};

const pausesWithin = (
  from: number,
  to: number,
): Pick<SlowRequest, 'loopMs' | 'gcMs'> => {
  const { loopMs, gcMs } = runtimePauses.within(from, to);
  return { loopMs: Math.round(loopMs), gcMs: Math.round(gcMs) };
};

export function requestTimingMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const timing = new RequestTiming();
  let finished = false;
  inFlight++;

  const record = (aborted: boolean) => {
    const to = performance.now();
    const totalMs = to - timing.startedAt;
    if (totalMs < SLOW_REQUEST_MS || isLive(req, res)) return;
    const route = (req.route as { path?: unknown } | undefined)?.path;
    const slowest = timing.slowestQuery;
    const item: Stored = {
      from: timing.startedAt,
      to,
      request: {
        timestamp: new Date().toISOString(),
        method: req.method,
        path: typeof route === 'string' ? route : '(sin ruta)',
        statusCode: res.statusCode,
        totalMs: Math.round(totalMs),
        waitMs: Math.round(timing.wait.ms),
        dbMs: Math.round(timing.db.ms),
        queries: timing.queries,
        newConnections: timing.newConnections,
        ...(slowest && {
          slowestQuery: slowest.shape,
          slowestQueryMs: slowest.ms,
        }),
        concurrent: inFlight - 1,
        aborted,
      },
    };
    stored.push(item);
    if (stored.length > MAX_SLOW_REQUESTS) stored.shift();
    // Se fija aquí: después la pausa sale de la lista y la causa se perdería.
    setTimeout(() => {
      item.pauses = pausesWithin(item.from, item.to);
    }, PAUSES_SETTLE_MS).unref();
  };

  res.once('finish', () => {
    finished = true;
    record(false);
  });
  // `close` llega también tras `finish`: solo anota lo que no se entregó.
  res.once('close', () => {
    if (!finished) record(true);
    inFlight--;
  });
  runWithRequestTiming(timing, next);
}

/** Las más recientes primero. Las que aún no fijan sus pausas se cruzan al leer. */
export function getSlowRequests(): SlowRequest[] {
  return stored
    .map(({ request, from, to, pauses }) => ({
      ...request,
      ...(pauses ?? pausesWithin(from, to)),
    }))
    .reverse();
}
