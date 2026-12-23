import type { Request, RequestHandler, Response } from 'express';
import compression = require('compression');

/** Por debajo de esto el ahorro no paga el trabajo de comprimir. */
export const HTTP_COMPRESSION_THRESHOLD_BYTES = 1024;

const EVENT_STREAM = 'text/event-stream';

/**
 * Las conexiones en vivo (SSE) nunca se comprimen: el compresor retiene los
 * eventos hasta llenar su búfer y la persona dejaría de ver los avisos al
 * instante. Lo que ya viene comprimido (imágenes, PDF, XLSX, zip) lo descarta
 * el filtro estándar de `compression`, que decide por `Content-Type`.
 */
export function shouldCompressResponse(req: Request, res: Response): boolean {
  if (String(req.headers.accept ?? '').includes(EVENT_STREAM)) return false;
  if (String(res.getHeader('Content-Type') ?? '').includes(EVENT_STREAM)) {
    return false;
  }
  return compression.filter(req, res);
}

/**
 * Comprime las respuestas de la API (brotli o gzip, según lo que acepte el
 * cliente). Se apaga sin desplegar código con `HTTP_COMPRESSION=off`: en ese
 * caso devuelve `null` y la API responde como antes.
 */
export function createHttpCompression(
  flag: string | undefined = process.env.HTTP_COMPRESSION,
): RequestHandler | null {
  if (flag?.trim().toLowerCase() === 'off') return null;
  return compression({
    threshold: HTTP_COMPRESSION_THRESHOLD_BYTES,
    filter: shouldCompressResponse,
  });
}
