/**
 * Utilidad para manejo de errores de API con estructura estandarizada
 *
 * Estructura de respuesta de API:
 * {
 *   success: boolean,
 *   message: string,
 *   data: any,
 *   error: {
 *     code: string,
 *     message: string,
 *     details: any
 *   }
 * }
 */

import { isPresentableApiMessage, parseApiError } from './parse-api-error';

export interface ApiResponse<T = any> {
  success: boolean;
  message: string;
  data?: T;
  error?: {
    code: string;
    message: string;
    details: any;
  };
}

export interface NormalizedApiPayload {
  success?: boolean;
  message?: string;
  error?: string;
  error_code?: string;
  statusCode?: number;
  timestamp?: string;
  /**
   * Segundos restantes hasta que se levante un rate limit (HTTP 429).
   * Lo emite `LoginRateLimitMiddleware` en el backend como `retryAfter`.
   * Se propaga para poder mostrar un countdown real en el modal de bloqueo.
   */
  retryAfter?: number;
  /**
   * Metadatos públicos del error (`details` de `VendixHttpException`). QUI-1093:
   * lista de sesiones activas cuando el plan alcanzó su tope.
   */
  details?: Record<string, unknown>;
}

export const NETWORK_ERROR_MESSAGE =
  'No pudimos comunicarnos con el servidor. Revisa tu conexión e inténtalo de nuevo.';

/** Textos en español por estado HTTP cuando el cuerpo no trae nada presentable. */
const HTTP_STATUS_MESSAGES: Record<number, string> = {
  400: 'Solicitud inválida',
  401: 'No autorizado. Por favor inicie sesión',
  403: 'Acceso denegado',
  404: 'Recurso no encontrado',
  429: 'Demasiadas solicitudes. Intente más tarde',
  500: 'Error interno del servidor',
  502: 'Error de gateway',
  503: 'Servicio no disponible',
  504: 'Tiempo de espera agotado',
};

function extractNestedMessage(value: any): string | null {
  if (typeof value === 'string') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === 'string').join(', ') || null;
  }

  if (value && typeof value === 'object') {
    if (typeof value.message === 'string') {
      return value.message;
    }

    if (Array.isArray(value.message)) {
      return value.message
        .filter((item: unknown) => typeof item === 'string')
        .join(', ') || null;
    }

    if (typeof value.error === 'string') {
      return value.error;
    }
  }

  return null;
}

/**
 * Extrae el mensaje de error de una respuesta de API
 * @param response Respuesta de la API
 * @returns Mensaje de error formateado
 */
export function extractApiErrorMessage(response: any): string {
  // status 0 = la petición no obtuvo respuesta (red, CORS, cola del navegador).
  // Su `error` es un TypeError del transporte ("Failed to fetch"), nunca un
  // mensaje de negocio: se devuelve un texto legible para el toast.
  if (response?.name === 'HttpErrorResponse' && response.status === 0) {
    return NETWORK_ERROR_MESSAGE;
  }

  // FQ2 (RQ2.4): todo error HTTP pasa por `parseApiError` (código, aduana de
  // idioma y genérico en español). Sin código, el texto de siempre se conserva
  // solo si es presentable (español); el crudo en inglés cae al texto por estado.
  if (response?.name === 'HttpErrorResponse') {
    const parsed = parseApiError(response);
    if (parsed.errorCode) return parsed.userMessage;
    const legacy = extractLegacyApiErrorMessage(response);
    if (isPresentableApiMessage(legacy)) return legacy;
    return HTTP_STATUS_MESSAGES[response.status] ?? parsed.userMessage;
  }

  return extractLegacyApiErrorMessage(response);
}

/** Extracción previa a FQ2, sin cambios: respuestas no HTTP y errores sin código. */
function extractLegacyApiErrorMessage(response: any): string {
  // Detectar error_code del nuevo sistema de error codes estandarizado
  const body = response?.error ?? response;
  if (body?.error_code) {
    return parseApiError(response).userMessage;
  }

  // Algunos errores HTTP vienen envueltos en un HttpErrorResponse donde
  // el body real está en `response.error`. Normalizamos ese caso primero.
  if (
    response &&
    typeof response === 'object' &&
    response.error &&
    typeof response.error === 'object'
  ) {
    // Reemplazamos `response` por su body para continuar con la extracción
    response = response.error;
  }

  // Si es una respuesta de API con nuestra estructura estandarizada
  if (response && typeof response === 'object' && 'success' in response) {
    const apiResponse = response as ApiResponse;

    if (!apiResponse.success) {
      // Caso 1: Si hay un objeto error con mensaje
      if (
        apiResponse.error &&
        typeof apiResponse.error === 'object' &&
        apiResponse.error.message
      ) {
        return apiResponse.error.message;
      }
      // Caso 2: Si error es un string
      if (typeof apiResponse.error === 'string') {
        return apiResponse.error;
      }
      // Caso 3: Si hay un mensaje en la raíz
      const apiMessage = extractNestedMessage(apiResponse.message);
      if (apiMessage) {
        return apiMessage;
      }
      // Caso por defecto
      return 'Error en la operación';
    }

    // Si success es true pero hay algún problema, usar el mensaje general
    if (apiResponse.success) {
      return apiResponse.message || 'Operación completada';
    }
  }

  const nestedMessage = extractNestedMessage(response?.message);
  if (nestedMessage) {
    return nestedMessage;
  }

  // Para errores HTTP estándar
  if (response && typeof response === 'object' && 'status' in response) {
    switch (response.status) {
      case 400:
        return 'Solicitud inválida';
      case 401:
        return 'No autorizado. Por favor inicie sesión';
      case 403:
        return 'Acceso denegado';
      case 404:
        return 'Recurso no encontrado';
      case 429:
        return 'Demasiadas solicitudes. Intente más tarde';
      case 500:
        return 'Error interno del servidor';
      case 502:
        return 'Error de gateway';
      case 503:
        return 'Servicio no disponible';
      case 504:
        return 'Tiempo de espera agotado';
      default:
        return `Error ${response.status}: ${response.message || 'Error desconocido'}`;
    }
  }

  // Para errores genéricos
  const genericMessage = extractNestedMessage(response?.message);
  if (genericMessage) {
    return genericMessage;
  }

  // Valor por defecto
  return 'Error desconocido';
}

/**
 * Normaliza la carga útil de respuesta de la API para que tenga siempre
 * una forma predecible y serializable. Útil para despachar a la store.
 */
export function normalizeApiPayload(response: any): NormalizedApiPayload {
  if (!response || typeof response !== 'object') {
    return { message: String(response) };
  }

  // Desenvaina HttpErrorResponse si está presente
  if (response.error && typeof response.error === 'object') {
    response = response.error;
  }

  const payload: NormalizedApiPayload = {};

  if ('success' in response) {
    payload.success = Boolean(response.success);
  }

  const message = extractNestedMessage(response.message);
  if (message) {
    payload.message = message;
  } else if (response.error && typeof response.error === 'string') {
    // caso en el que `error` es string y contiene mensaje
    payload.message = response.error;
  }

  // Extraer `error` si existe y es string o contiene message
  if (typeof response.error === 'string') {
    payload.error = response.error;
  } else if (
    response.error &&
    typeof response.error === 'object' &&
    response.error.message
  ) {
    payload.error = extractNestedMessage(response.error.message) ?? undefined;
  }

  if (typeof response.statusCode === 'number') {
    payload.statusCode = response.statusCode;
  } else if (typeof response.status === 'number') {
    payload.statusCode = response.status;
  }

  if (typeof response.timestamp === 'string') {
    payload.timestamp = response.timestamp;
  }

  if (typeof response.error_code === 'string') {
    payload.error_code = response.error_code;
  }

  // Propaga `retryAfter` (segundos) de las respuestas 429 del rate limit,
  // para alimentar el countdown del modal de bloqueo de login.
  if (typeof response.retryAfter === 'number') {
    payload.retryAfter = response.retryAfter;
  }

  if (response.details && typeof response.details === 'object') {
    payload.details = response.details as Record<string, unknown>;
  }

  return payload;
}

/**
 * Verifica si una respuesta de API fue exitosa
 * @param response Respuesta de la API
 * @returns true si la operación fue exitosa, false en caso contrario
 */
export function isApiSuccess(response: any): boolean {
  if (response && typeof response === 'object' && 'success' in response) {
    return (response as ApiResponse).success === true;
  }
  return false;
}
