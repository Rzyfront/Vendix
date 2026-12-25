import type { NextFunction, Request, Response } from 'express';
import { performance } from 'perf_hooks';
import { RequestTiming, runWithRequestTiming } from './request-timing';
import { runtimePauses } from './runtime-pauses';

/** Desde aquí una respuesta se nota: es la meta del 5 % más lento (QUI-1396). */
export const SLOW_REQUEST_MS = 400;
const MAX_SLOW_REQUESTS = 100;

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
  /** Otras peticiones que se estaban atendiendo al terminar esta. */
  concurrent: number;
}

interface Stored {
  request: Omit<SlowRequest, 'loopMs' | 'gcMs'>;
  from: number;
  to: number;
}

const stored: Stored[] = [];
let inFlight = 0;

const isLive = (res: Response): boolean =>
  String(res.getHeader('content-type') ?? '').startsWith('text/event-stream');

export function requestTimingMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const timing = new RequestTiming();
  inFlight++;
  res.once('close', () => inFlight--);
  res.once('finish', () => {
    const to = performance.now();
    const totalMs = to - timing.startedAt;
    if (totalMs < SLOW_REQUEST_MS || isLive(res)) return;
    const route = (req.route as { path?: unknown } | undefined)?.path;
    stored.push({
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
        concurrent: inFlight - 1,
      },
    });
    if (stored.length > MAX_SLOW_REQUESTS) stored.shift();
  });
  runWithRequestTiming(timing, next);
}

/** Las más recientes primero. Las pausas se cruzan al leer: ya llegaron todas. */
export function getSlowRequests(): SlowRequest[] {
  return stored
    .map(({ request, from, to }) => {
      const { loopMs, gcMs } = runtimePauses.within(from, to);
      return { ...request, loopMs: Math.round(loopMs), gcMs: Math.round(gcMs) };
    })
    .reverse();
}
