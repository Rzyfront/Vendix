import * as v8 from 'v8';

/**
 * QUI-1050: `/api/health` es público, así que solo puede devolver el estado.
 * Memoria, uptime, versión, IP del cliente y saltos de proxy quedan detrás de
 * `?detail=1` + cabecera `x-health-token` igual a `HEALTH_DETAILS_TOKEN`.
 *
 * Función pura (salvo `process.*`) para poder probar la decisión sin levantar
 * la app. Nunca responde 401: sin token válido devuelve el cuerpo mínimo, para
 * no revelar que existe un modo detallado.
 */
export interface HealthRequestLike {
  query?: Record<string, unknown>;
  headers?: Record<string, unknown>;
}

export interface HealthDeps {
  token?: string;
  clientIp?: string;
  trustProxyHops?: number;
  now?: () => string;
  uptime?: () => number;
  memory?: () => NodeJS.MemoryUsage;
  version?: string;
}

export function buildHealthPayload(req: HealthRequestLike, deps: HealthDeps = {}) {
  const now = deps.now ?? (() => new Date().toISOString());
  const minimal = { status: 'ok' as const, timestamp: now() };

  const wantsDetail = String(req.query?.detail ?? '') === '1';
  const expected = deps.token;
  const provided = String(req.headers?.['x-health-token'] ?? '');
  const authorized = !!expected && provided.length > 0 && provided === expected;

  if (!wantsDetail || !authorized) return minimal;

  const mem = (deps.memory ?? (() => process.memoryUsage()))();
  const heap = v8.getHeapStatistics();
  return {
    ...minimal,
    uptime: (deps.uptime ?? (() => process.uptime()))(),
    memory: {
      rss: mem.rss,
      heapTotal: heap.heap_size_limit,
      heapUsed: mem.heapUsed,
      external: mem.external,
      arrayBuffers: mem.arrayBuffers,
    },
    version: deps.version ?? process.env.npm_package_version ?? '1.0.0',
    client_ip: deps.clientIp,
    trust_proxy_hops: deps.trustProxyHops,
  };
}
