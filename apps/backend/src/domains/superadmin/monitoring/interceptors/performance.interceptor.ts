import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  HttpException,
  Optional,
} from '@nestjs/common';
import { SSE_METADATA } from '@nestjs/common/constants';
import { Observable, defer } from 'rxjs';
import { tap, catchError, finalize } from 'rxjs/operators';
import { PerformanceCollectorService } from '../services/performance-collector.service';
import { PlatformAlertService } from '../../../../common/platform-alerts/platform-alert.service';
import {
  alertIdentityFromRequest,
  safeRouteParams,
} from '../../../../common/platform-alerts/platform-alert-sanitize';
import { uncaughtDataErrorStatus } from '../../../../common/filters/http-exception.filter';
import { getRequestIdFromRequest } from '../../../../common/middleware/request-id.middleware';

const EXCLUDED_PATHS = [
  '/health',
  '/api-docs',
  '/monitoring/performance',
  '/monitoring/overview',
  '/stream',
];
const UUID_REGEX =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const NUMERIC_ID_REGEX = /\/\d+(?=\/|$)/g;

@Injectable()
export class PerformanceInterceptor implements NestInterceptor {
  constructor(
    private readonly collector: PerformanceCollectorService,
    // QUI-1010: respuestas lentas → alerta informativa del bot de monitoreo.
    @Optional() private readonly alerts?: PlatformAlertService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const req = context.switchToHttp().getRequest();
    const url: string = req.url || '';

    // Fast path: skip excluded routes
    if (EXCLUDED_PATHS.some((p) => url.includes(p))) {
      return next.handle();
    }

    const start = process.hrtime.bigint();
    const method = req.method;
    const path = this.getPath(req);
    // QUI-1010: un stream SSE emite durante minutos; su duración no es latencia.
    const isSse = Reflect.getMetadata(SSE_METADATA, context.getHandler()) === true;
    if (isSse) return this.measureLive(context, next, { method, path, start });

    const reportSlow = (statusCode: number, duration: number) => {
      // Identidad explícita: esto corre fuera del AsyncLocalStorage del
      // request, así que la alerta salía como «Plataforma (sin tienda)».
      const who = alertIdentityFromRequest(req);
      this.alerts?.captureSlowRequest({
        method,
        route: path,
        durationMs: duration,
        statusCode,
        organizationId: who.organizationId,
        storeId: who.storeId,
        userId: who.userId,
        requestId: getRequestIdFromRequest(req) ?? null,
        params: safeRouteParams(req.params),
      });
    };

    this.collector.trackActiveRequest(1);
    return next.handle().pipe(
      tap(() => {
        const duration = Number(process.hrtime.bigint() - start) / 1_000_000;
        const statusCode = context.switchToHttp().getResponse().statusCode;
        this.collector.record({ method, path, statusCode, duration });
        this.collector.trackActiveRequest(-1);
        reportSlow(statusCode, duration);
      }),
      catchError((err) => {
        const duration = Number(process.hrtime.bigint() - start) / 1_000_000;
        const statusCode = err instanceof HttpException ? err.getStatus() : 500;
        this.collector.record({ method, path, statusCode, duration });
        this.collector.trackActiveRequest(-1);
        // Un 5xx ya tiene su propio aviso, con la misma causa (QUI-1439).
        // Un error de datos sin atrapar sale como 4xx: el filtro no lo avisa.
        const answered = uncaughtDataErrorStatus(err) ?? statusCode;
        if (answered < 500) reportSlow(answered, duration);
        throw err;
      }),
    );
  }

  /**
   * QUI-1396: una respuesta en vivo es UNA conexión, no una llamada por
   * mensaje. Se registra una vez, con el tiempo hasta el primer mensaje, y
   * sigue activa hasta que termina, falla o la persona la cierra. Si se cierra
   * o termina sin haber enviado nada, cuenta con lo que alcanzó a esperar. Un
   * error posterior al primer mensaje se suma a los errores sin contar otra
   * llamada.
   */
  private measureLive(
    context: ExecutionContext,
    next: CallHandler,
    call: { method: string; path: string; start: bigint },
  ): Observable<any> {
    let recorded = false;
    const record = (statusCode: number) => {
      recorded = true;
      const duration = Number(process.hrtime.bigint() - call.start) / 1_000_000;
      this.collector.record({
        method: call.method,
        path: call.path,
        statusCode,
        duration,
        live: true,
      });
    };
    const currentStatus = (): number =>
      context.switchToHttp().getResponse().statusCode;

    const measured = next.handle().pipe(
      tap(() => {
        if (!recorded) record(currentStatus());
      }),
      catchError((err) => {
        const statusCode = err instanceof HttpException ? err.getStatus() : 500;
        if (recorded) this.collector.recordLateError(statusCode);
        else record(statusCode);
        throw err;
      }),
      // Corre una sola vez: al terminar, al fallar o al cerrarse la conexión.
      finalize(() => {
        if (!recorded) record(currentStatus());
        this.collector.trackActiveRequest(-1);
      }),
    );
    // Se suma al suscribirse: si la persona cierra antes, no queda una
    // petición activa que nadie va a descontar.
    return defer(() => {
      this.collector.trackActiveRequest(1);
      return measured;
    });
  }

  private getPath(req: any): string {
    // Prefer NestJS/Express route path (already has :id params)
    if (req.route?.path) {
      return req.route.path;
    }
    // Fallback: normalize the URL manually
    return this.normalizePath(req.url || '');
  }

  private normalizePath(url: string): string {
    let path = url.split('?')[0]; // Remove query string
    path = path.replace(UUID_REGEX, ':uuid');
    path = path.replace(NUMERIC_ID_REGEX, '/:id');
    return path;
  }
}
