/**
 * QUI-1093 — tope de usuarios conectados a la vez por plan.
 *
 * Lectura de los errores del backend cuando la tienda alcanzó el tope de
 * sesiones de su plan:
 *  - `AUTH_SESSION_LIMIT_001`: la persona (no owner) queda bloqueada.
 *  - `AUTH_SESSION_LIMIT_OWNER_001`: el owner recibe la lista de sesiones
 *    activas y elige cuál cerrar para entrar.
 *  - `AUTH_SESSION_CLOSED_001`: el owner cerró esta sesión para entrar.
 */

export const SESSION_LIMIT_CODE = 'AUTH_SESSION_LIMIT_001';
export const SESSION_LIMIT_OWNER_CODE = 'AUTH_SESSION_LIMIT_OWNER_001';
export const SESSION_CLOSED_CODE = 'AUTH_SESSION_CLOSED_001';
/** QUI-1228: alguien cerró esta sesión desde Configuración → Seguridad. */
export const SESSION_CLOSED_FROM_SECURITY_CODE = 'AUTH_SESSION_CLOSED_002';
/** La tienda de la sesión quedó inactiva: el refresh la corta con su motivo. */
export const STORE_INACTIVE_CODE = 'AUTH_STORE_INACTIVE_001';

export interface ActiveStoreSession {
  id: number;
  user_id: number | null;
  user_name: string;
  user_email: string | null;
  device: string;
  ip_address: string | null;
  last_activity: string | null;
}

export interface SessionLimitOwnerPrompt {
  message: string;
  limit: number;
  sessionsToClose: number;
  sessions: ActiveStoreSession[];
}

interface ErrorBody {
  error_code?: unknown;
  message?: unknown;
  details?: unknown;
}

/** Cuerpo del error, venga como HttpErrorResponse o ya normalizado. */
function bodyOf(error: unknown): ErrorBody | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as { error?: unknown };
  if (candidate.error && typeof candidate.error === 'object') {
    return candidate.error as ErrorBody;
  }
  return error as ErrorBody;
}

export function sessionErrorCode(error: unknown): string | null {
  const code = bodyOf(error)?.error_code;
  return typeof code === 'string' ? code : null;
}

/** Datos del aviso del owner, o `null` si el error es de otro tipo. */
export function readOwnerSessionPrompt(
  error: unknown,
): SessionLimitOwnerPrompt | null {
  const body = bodyOf(error);
  if (!body || body.error_code !== SESSION_LIMIT_OWNER_CODE) return null;
  const details = (body.details ?? {}) as {
    limit?: unknown;
    sessions_to_close?: unknown;
    sessions?: unknown;
  };
  const sessions = Array.isArray(details.sessions)
    ? (details.sessions as ActiveStoreSession[])
    : [];
  const limit = Number(details.limit) || 1;
  return {
    message:
      typeof body.message === 'string'
        ? body.message
        : 'Ya hay una sesión activa. ¿Quieres cerrarla para entrar?',
    limit,
    sessionsToClose: Math.max(1, Number(details.sessions_to_close) || 1),
    sessions,
  };
}
