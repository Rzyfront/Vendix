import {
  HttpContextToken,
  HttpErrorResponse,
  HttpInterceptorFn,
} from '@angular/common/http';
import { catchError, from, switchMap, throwError } from 'rxjs';

import { NETWORK_ERROR_MESSAGE } from '../utils/api-error-handler';

/**
 * FQ2 (RQ2.4) · Red de seguridad de errores HTTP.
 *
 * NORMALIZA, NO AVISA. Este interceptor nunca muestra toasts ni modales: eso
 * lo hacen las pantallas y los interceptores especializados (paywall, compuerta
 * fiscal, aprobaciones). Lo que sí hace es que TODO error llegue a
 * `parseApiError` con la forma del contrato `{ error_code, message, … }`:
 *
 *  - 5xx cuyo cuerpo no es un objeto (HTML de un proxy, texto plano, vacío) →
 *    cuerpo `SYS_INTERNAL_001`; sin trazas ni texto del servidor.
 *  - Estado 0 (sin conexión, CORS, cola del navegador) → cuerpo con el mensaje
 *    de red en español, en lugar del `ProgressEvent` del transporte.
 *  - Cuerpo `Blob` con JSON (descargas que fallan) → el objeto parseado, solo
 *    si la petición lo pide con {@link NORMALIZE_BLOB_ERROR}: varias pantallas
 *    antiguas leen el `Blob` por su cuenta y no deben dejar de hacerlo.
 *
 * Un cuerpo que ya trae `error_code` NO se toca: es el que ya manejaron los
 * demás interceptores. Se registra DESPUÉS de todos en `app.config.ts`.
 */

/** Marca una petición cuyo error no se debe normalizar. */
export const SKIP_ERROR_SAFETY = new HttpContextToken<boolean>(() => false);

/** Pide convertir un `Blob` con JSON de error en objeto (descargas). */
export const NORMALIZE_BLOB_ERROR = new HttpContextToken<boolean>(() => false);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function rebuild(err: HttpErrorResponse, body: unknown): HttpErrorResponse {
  return new HttpErrorResponse({
    error: body,
    headers: err.headers,
    status: err.status,
    statusText: err.statusText,
    url: err.url ?? undefined,
  });
}

function normalize(err: HttpErrorResponse, body: unknown): HttpErrorResponse {
  if (err.status === 0) {
    return rebuild(err, { error_code: null, message: NETWORK_ERROR_MESSAGE });
  }
  if (err.status >= 500 && !(isRecord(body) && body['error_code'])) {
    return rebuild(err, {
      statusCode: err.status,
      error_code: 'SYS_INTERNAL_001',
      message: isRecord(body) ? body['message'] : undefined,
      request_id: isRecord(body) ? body['request_id'] : undefined,
    });
  }
  return err;
}

export const errorSafetyInterceptor: HttpInterceptorFn = (req, next) =>
  next(req).pipe(
    catchError((err: unknown) => {
      if (!(err instanceof HttpErrorResponse) || req.context.get(SKIP_ERROR_SAFETY)) {
        return throwError(() => err);
      }

      if (typeof Blob !== 'undefined' && err.error instanceof Blob) {
        if (!req.context.get(NORMALIZE_BLOB_ERROR)) {
          return throwError(() => err);
        }
        const blob = err.error;
        return from(blob.text()).pipe(
          switchMap((text) => {
            let parsed: unknown = null;
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = null;
            }
            return throwError(() => normalize(rebuild(err, parsed), parsed));
          }),
        );
      }

      if (err.status === 0 || err.status >= 500) {
        return throwError(() => normalize(err, err.error));
      }
      return throwError(() => err);
    }),
  );
