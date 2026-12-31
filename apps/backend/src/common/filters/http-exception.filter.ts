import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import {
  type ErrorCodeEntry,
  ErrorCodes,
  FinancialSplitErrors,
  VendixHttpException,
  isPrismaBusyError,
} from '../errors';
import { hasPaymentAppliedMark, paymentAppliedDetails } from '../errors/mark-payment-applied.util';
import { RequestContextService } from '../context/request-context.service';
import {
  alertIdentityFromRequest,
  routeKeyOf,
  safeRouteParams,
} from '../platform-alerts/platform-alert-sanitize';
import { redactSensitiveRoute } from '../utils/sensitive-route.util';
import { getRequestIdFromRequest } from '../middleware/request-id.middleware';
import type { HttpFailureInput } from '../platform-alerts/platform-alert.service';

/** Lo que el filtro usa del bot de monitoreo (QUI-1010). */
export interface HttpFailureSink {
  captureHttpFailure(input: HttpFailureInput): void;
}

/**
 * DESAJUSTE DE TIPO EN UN VALOR — el ÚNICO subconjunto de
 * `PrismaClientValidationError` que se traduce a 400.
 *
 * POR QUÉ EL CRITERIO ES TAN ESTRECHO. `PrismaClientValidationError` mezcla dos
 * poblaciones que no se parecen en nada:
 *
 *   1. «Unknown argument `foo`», «Argument `data` is missing», «needs at least
 *      one argument» ⇒ la consulta la construyó MAL Vendix. Es un bug del
 *      servidor. Si lo convirtiéramos en 400, el bug dejaría de aparecer en la
 *      tasa de 5xx y se volvería invisible justo cuando más urge verlo.
 *   2. «Invalid value provided. Expected Int, provided String» ⇒ el valor lo
 *      mandó el cliente. Eso sí es 400, y es lo único que este patrón captura.
 *
 * Se aceptan las dos redacciones porque Prisma cambió el texto entre mayores
 * («Got invalid value» en la 4.x, «Invalid value provided» desde la 5.x) y un
 * bump de versión no debe reabrir el 500 en silencio.
 *
 * LA TERCERA REDACCIÓN — «Unable to fit value N into a 64-bit signed integer»
 * — es de la misma población 2 y por el mismo motivo: el número lo escribió el
 * cliente. Es el hermano de P2020 un peldaño más arriba: P2020 lo rechaza
 * Postgres cuando el valor cabe en 64 bits pero no en la columna `Int`; ÉSTE lo
 * rechaza el serializador de Prisma cuando ni siquiera cabe en 64 bits, así que
 * la consulta nunca llega a la base y no hay código P20xx que mapear.
 *
 * Sin esta rama, CUALQUIER ruta con `:id` devolvía 500 ante un identificador
 * absurdamente largo: `ParseIntPipe` lo acepta —«99999999999999999999» es un
 * entero sintácticamente válido— y el fallo aparecía como `SYS_INTERNAL_001`.
 * Verificado sobre 11 rutas del dominio de facturación; el defecto no era de
 * facturación sino de este filtro, que es donde se corrige una sola vez.
 */
const PRISMA_VALUE_TYPE_MISMATCH =
  /Invalid value provided\.\s*Expected|Got invalid value|Unable to fit value .* into a 64-bit signed integer/i;

/**
 * FQ2 (RQ2.2): nombres legibles para `details.field` de un P2002. Solo columnas
 * que una persona reconoce en el formulario; cualquier otra (ids de tenant,
 * nombres de índice, tablas) se omite: el campo es opcional y nunca debe
 * filtrar el esquema (R4).
 */
const READABLE_UNIQUE_FIELDS: Record<string, string> = {
  email: 'correo electrónico',
  name: 'nombre',
  prefix: 'prefijo',
  code: 'código',
  sku: 'SKU',
  slug: 'identificador de la dirección web',
  phone: 'teléfono',
  document_number: 'número de documento',
  tax_id: 'NIT o documento fiscal',
  username: 'usuario',
  barcode: 'código de barras',
};

function readableUniqueField(meta: unknown): string | undefined {
  const target = (meta as { target?: unknown } | undefined)?.target;
  if (!Array.isArray(target)) return undefined;
  for (const column of target) {
    if (typeof column === 'string' && READABLE_UNIQUE_FIELDS[column]) {
      return READABLE_UNIQUE_FIELDS[column];
    }
  }
  return undefined;
}

/** Errores de datos de Prisma que se responden como 4xx: único, inexistente y en uso. */
const DATA_ERROR_ENTRIES: Record<string, ErrorCodeEntry | undefined> = {
  P2002: ErrorCodes.SYS_DUPLICATE_001,
  P2025: ErrorCodes.SYS_RECORD_MISSING_001,
  P2003: ErrorCodes.SYS_IN_USE_001,
};

/**
 * Un error de datos que nadie atrapó y que este filtro responde como 4xx (ya
 * existe, no está, valor inválido): ese código. `null` si no es uno de ellos.
 */
export function uncaughtDataErrorStatus(error: unknown): number | null {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2020') return ErrorCodes.SYS_VALUE_OUT_OF_RANGE_001.httpStatus;
    const entry = DATA_ERROR_ENTRIES[error.code];
    if (entry) return entry.httpStatus;
  }
  return error instanceof Prisma.PrismaClientValidationError &&
    PRISMA_VALUE_TYPE_MISMATCH.test(error.message)
    ? ErrorCodes.SYS_INVALID_FIELD_VALUE_001.httpStatus
    : null;
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  /** `failures`: el bot de monitoreo registra cada 5xx (main.ts lo inyecta). */
  constructor(private readonly failures?: HttpFailureSink) {}

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    const safePath = redactSensitiveRoute(request.url);

    const requestId =
      getRequestIdFromRequest(request) ?? RequestContextService.getRequestId();

    let status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    // Extract error_code and details based on exception type
    let errorCode: string | undefined;
    let details: any;
    let message: any;

    if (exception instanceof VendixHttpException) {
      errorCode = exception.errorCode;
      const resp = exception.getResponse() as any;
      message = resp.message || resp;
      details = resp.details;
    } else if (exception instanceof HttpException) {
      const resp = exception.getResponse() as any;
      if (resp?.error_code) errorCode = resp.error_code;
      // D.3 (ERR-22): el ThrottlerGuard de fábrica lanza 429 sin error_code.
      // Solo se etiqueta cuando nadie puso código (los 429 de dominio son
      // VendixHttpException y van por la rama de arriba, intactos).
      if (!errorCode && status === HttpStatus.TOO_MANY_REQUESTS) {
        errorCode = ErrorCodes.RATE_LIMIT_001.code;
      }
      details = resp?.details;

      // QUI-606: si el exceptionFactory del ValidationPipe global (en
      // main.ts) ya produjo un `validationErrors[]` con shape canónico
      // (caso bulk customers), lo preservamos tal cual bajo `details`.
      if (Array.isArray(resp?.validationErrors)) {
        details = { ...(details || {}), validationErrors: resp.validationErrors };
      }

      // RED DE SEGURIDAD PARA EXCEPCIONES LEGADAS QUE PONEN `blockers` EN LA
      // RAÍZ DEL CUERPO.
      //
      // Este filtro RECONSTRUYE la respuesta: sólo `error_code`, `details` y
      // `validationErrors` sobreviven, así que cualquier
      // `new BadRequestException({ message, blockers })` perdía sus
      // bloqueadores en silencio y el cliente recibía «hay validaciones que
      // fallaron» sin una sola línea de cuáles. `details` es el ÚNICO punto de
      // lectura del frontend (`readApiBlockers` en
      // `core/utils/parse-api-error.ts` lee `details.blockers[]`), así que se
      // promueven acá.
      //
      // No duplica: si el servicio ya los mandó bajo `details` —que es la forma
      // correcta y la que usa `VendixHttpException`— esta rama no toca nada.
      if (Array.isArray(resp?.blockers) && !details?.blockers) {
        details = { ...(details || {}), blockers: resp.blockers };
      }

      const rawMessage =
        resp && typeof resp === 'object'
          ? (resp.message ?? resp.error ?? exception.message)
          : (resp ?? exception.message);

      if (Array.isArray(rawMessage)) {
        if (!errorCode) errorCode = 'SYS_VALIDATION_001';
        // Para el path no-bulk seguimos exponiendo el array de strings
        // estándar de NestJS, pero bajo `details.validationErrors` para
        // que el frontend tenga un único punto de lectura.
        if (!details?.validationErrors) {
          details = { ...(details || {}), validationErrors: rawMessage };
        }
        message = 'Validation failed';
      } else if (typeof rawMessage === 'string') {
        message = rawMessage;
      } else {
        message = exception.message || 'Request failed';
      }
    } else if (
      exception instanceof Error &&
      /FINANCIAL_SPLIT_(LOCKED|ACCOUNT_REQUIRED|INVALID_SOURCE|INVALID_ACCOUNT|INVALID_INVOICE|UNBALANCED|OVERPAYMENT)/.test(exception.message)
    ) {
      // Only our named DB invariants: never turn arbitrary Prisma failures into
      // client errors, and never expose the SQL/request echoed by Prisma.
      const entry = exception.message.includes('FINANCIAL_SPLIT_OVERPAYMENT')
        ? FinancialSplitErrors.SPLIT_PAYMENT_AMOUNT
        : FinancialSplitErrors.SPLIT_ACCOUNT_LOCKED;
      status = entry.httpStatus;
      errorCode = entry.code;
      message = entry.devMessage;
    } else if (
      exception instanceof Prisma.PrismaClientKnownRequestError &&
      exception.code === 'P2020'
    ) {
      /**
       * P2020 — «value out of range for type integer».
       *
       * `ParseIntPipe` NO lo ataja: `999999999999999999` es un entero
       * sintácticamente válido, así que el pipe lo deja pasar y quien lo rechaza
       * es Postgres (SQLSTATE 22003) ya dentro de la consulta. El resultado era
       * un 500 por una petición que el cliente formuló mal, en CUALQUIER
       * endpoint con `:id`.
       *
       * P2002/P2025/P2003 se traducen en ramas propias (FQ2): un servicio que
       * ya los captura y lanza su `VendixHttpException` nunca llega aquí, así
       * que su mensaje de dominio no se tapa; esto es solo la red de seguridad
       * para los que se escapan.
       */
      const entry = ErrorCodes.SYS_VALUE_OUT_OF_RANGE_001;
      status = entry.httpStatus;
      errorCode = entry.code;
      message = entry.devMessage;
      // El texto crudo trae el fragmento de la invocación con nombres de tabla
      // y columna: se queda en el log del servidor, nunca en la respuesta.
      console.error(
        `[AllExceptionsFilter] Prisma P2020 on ${request.method} ${safePath}:`,
        redactSensitiveRoute(exception.message, request.url),
      );
    } else if (
      exception instanceof Prisma.PrismaClientKnownRequestError &&
      DATA_ERROR_ENTRIES[exception.code]
    ) {
      /**
       * FQ2 (RQ2.2) — red de seguridad para los errores de datos que un servicio
       * dejó escapar: único repetido (P2002 ⇒ 409), registro inexistente
       * (P2025 ⇒ 404) y llave foránea (P2003 ⇒ 409), cada uno con su
       * `error_code` propio (SYS_DUPLICATE_001 / SYS_RECORD_MISSING_001 /
       * SYS_IN_USE_001). Antes eran 500 y el
       * usuario veía «Internal server error». El texto crudo de Prisma (tabla,
       * columna, invocación) solo va al log.
       */
      const entry = DATA_ERROR_ENTRIES[exception.code]!;
      // Cada rama lleva SIEMPRE su `error_code` propio (nunca uno que un
      // servicio también lance): así el frontend distingue esta red de
      // seguridad de un 409/404 de negocio (P1-1 de la revisión r1).
      status = entry.httpStatus;
      errorCode = entry.code;
      message = entry.devMessage;
      if (exception.code === 'P2002') {
        const field = readableUniqueField(exception.meta);
        if (field) details = { field };
      }
      console.error(
        `[AllExceptionsFilter] Prisma ${exception.code} on ${request.method} ${safePath}:`,
        redactSensitiveRoute(exception.message, request.url),
      );
    } else if (isPrismaBusyError(exception)) {
      /**
       * P2028 (transacción interactiva vencida) y P2024 (pool sin conexiones
       * libres): la base está saturada, no hay nada mal en la petición y
       * Prisma ya hizo rollback. El usuario ve un mensaje para reintentar en
       * vez de un 500 genérico; el texto de Prisma (tiempos, ids de la tx) se
       * queda en el log.
       */
      const entry = ErrorCodes.SYS_BUSY_001;
      status = entry.httpStatus;
      errorCode = entry.code;
      message = entry.devMessage;
      console.error(
        `[AllExceptionsFilter] Prisma ${exception.code} (database busy) on ${request.method} ${safePath}:`,
        redactSensitiveRoute(exception.message, request.url),
      );
    } else if (
      exception instanceof Prisma.PrismaClientValidationError &&
      PRISMA_VALUE_TYPE_MISMATCH.test(exception.message)
    ) {
      const entry = ErrorCodes.SYS_INVALID_FIELD_VALUE_001;
      status = entry.httpStatus;
      errorCode = entry.code;
      message = entry.devMessage;
      // Mismo motivo que arriba: el mensaje de Prisma reproduce el objeto de la
      // consulta completo, con los nombres de campo del modelo.
      console.error(
        `[AllExceptionsFilter] Prisma validation (value type mismatch) on ${request.method} ${safePath}:`,
        redactSensitiveRoute(exception.message, request.url),
      );
    } else {
      errorCode = 'SYS_INTERNAL_001';
      // FQ2: mensaje en español, sin traza ni texto del error (la política de
      // `devDetails` de abajo no cambia). El número de soporte viaja SOLO en
      // `request_id`: el frontend lo agrega una vez (`withApiErrorReference`
      // en toasts, el estado vacío); repetirlo aquí lo mostraba dos veces.
      message = 'Ocurrió un error inesperado. Si se repite, comunícate con soporte.';
      console.error(
        `[AllExceptionsFilter] Unhandled exception on ${request.method} ${safePath}:`,
        redactSensitiveRoute(exception instanceof Error ? exception.stack || exception.message : String(exception), request.url),
      );
    }

    // El cobro ya había entrado cuando falló (ver `markPaymentApplied`).
    if (hasPaymentAppliedMark(exception)) {
      details = { ...(details || {}), ...paymentAppliedDetails(exception) };
    }

    const responseBody: Record<string, any> = {
      statusCode: status,
      ...(errorCode && { error_code: errorCode }),
      message: typeof message === 'string' ? redactSensitiveRoute(message, request.url) : message,
      ...(details && { details }),
      // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · Round 2 MAJOR.
      // Surface the per-request id from AsyncLocalStorage so the frontend
      // can quote it in the same toast it shows when something fails —
      // operators were stuck copy-pasting the timestamp and the order id to
      // get support to find their request.
      //
      // CP-PURCHASE-TRANSPARENCY H.1 — corrección de un comentario falso.
      // Aquí decía que «the audit log on the server side already carries it».
      // NO era cierto: `audit_logs` no tenía siquiera columna donde guardarlo,
      // y cuando la columna llegó nadie la escribía (0 de 33.590 filas). Ese
      // comentario era peor que no tener nada, porque afirmaba una garantía
      // inexistente sobre la que alguien podía diseñar. Desde H.1
      // `AuditService.log()` sí persiste `audit_logs.request_id`, PERO solo
      // cuando el ALS está poblado: el id que va en esta respuesta puede no
      // tener fila de auditoría gemela, y el que va en la auditoría puede
      // faltar. Correlacionar por este campo es best-effort, no una garantía.
      //
      // QUI-1049 P3 / QUI-1019: la fuente de verdad es el id que
      // `requestIdMiddleware` dejó en el `req` (el mismo de la cabecera
      // `X-Request-Id`). El filtro corre fuera del AsyncLocalStorage, así que
      // leer el ALS aquí devolvía el contexto de OTRA petición.
      ...(requestId ? { request_id: requestId } : {}),
      timestamp: new Date().toISOString(),
      path: safePath,
    };

    // Dev-friendly error details
    //
    // Política:
    // - production → NUNCA filtrar stack ni el objeto error. Aunque
    //   `NODE_ENV !== 'production'` ya bloqueaba prod, el bug que vimos en
    //   api.vendix.com era el camino inverso: cuando NODEENV estaba unset,
    //   `undefined !== 'production'` resuelve a true y el stack con paths
    //   internos (`/app/src/main.ts:303:27`, `@nestjs/core/...`) se filtraba
    //   a internet. Ahora la rama unset cae en "no exponer".
    // - dev (`development`/`dev`/`local`) → exponer para diagnosticar.
    // - staging/test/UNSET → no exponer por defecto. Si el operador quiere
    //   stack en staging debe setear `EXPOSE_DEV_ERRORS=true` explícito.
    const isProd = process.env.NODE_ENV === 'production';
    const exposeDevDetails =
      !isProd &&
      (['development', 'dev', 'local'].includes(
        process.env.NODE_ENV ?? '',
      ) ||
        process.env.EXPOSE_DEV_ERRORS === 'true');

    if (exposeDevDetails) {
      // Solo nombre + stack. NO se incluye `error: exception` (objeto entero)
      // porque en excepciones con `response.body` puede traer payload gigante
      // o referencias circulares que revientan JSON.stringify.
      responseBody['devDetails'] = {
        name: exception instanceof Error ? exception.name : 'UnknownException',
        stack: exception instanceof Error ? redactSensitiveRoute(exception.stack, request.url) : undefined,
      };
    }

    this.reportFailure(request, status, errorCode, exception);
    response.status(status).json(responseBody);
  }

  /** 5xx → bot de monitoreo (QUI-1010). Solo ruta sin valores y el error: nunca cuerpo ni cabeceras. */
  private reportFailure(
    request: Request,
    status: number,
    errorCode: string | undefined,
    exception: unknown,
  ): void {
    if (!this.failures || status < 500) return;
    try {
      // Identidad explícita (req.user o dominio público): el filtro corre fuera
      // del ALS del request, y sin esto el bot reportaba «Plataforma (sin tienda)».
      const who = alertIdentityFromRequest(request);
      this.failures.captureHttpFailure({
        method: request.method,
        route: routeKeyOf(request),
        status,
        errorCode,
        error: exception,
        requestId:
          RequestContextService.asyncLocalStorage.getStore()?.request_id ?? null,
        organizationId: who.organizationId,
        storeId: who.storeId,
        userId: who.userId,
        params: safeRouteParams(request.params as Record<string, unknown>),
      });
    } catch {
      // El aviso nunca cambia la respuesta al cliente.
    }
  }
}
