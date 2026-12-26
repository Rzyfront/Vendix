import type { Request } from 'express';

/** Lo único que se acepta de la ficha con que se presenta un programa de IA. */
export interface OauthClientMetadata {
  client_name?: string;
  redirect_uris: string[];
  application_type: 'web' | 'native';
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: 'none';
}

const LOOPBACK = new Set(['localhost', '127.0.0.1']);
const MAX_REDIRECTS = 10;
const MAX_URI_LENGTH = 2000;

/** A quién pertenece la dirección de regreso; lo demás se avisa en pantalla. */
const KNOWN_HOSTS: Record<string, string> = {
  'claude.ai': 'Claude',
  'claude.com': 'Claude',
  'chatgpt.com': 'ChatGPT',
  'www.cursor.com': 'Cursor',
  'cursor.com': 'Cursor',
};

/** `https`, o `http` en este mismo computador. Nada de otros esquemas. */
export function isAllowedRedirect(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_URI_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || value.includes('#')) return false;
  return LOOPBACK.has(url.hostname)
    ? url.protocol === 'http:'
    : url.protocol === 'https:';
}

/** Nombre legible: sin controles ni marcas de dirección que engañen al leerlo. */
export function cleanClientName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim();
  return name || undefined;
}

/**
 * Rehace la ficha con valores nuestros: sin secretos, solo código con
 * renovación y direcciones de regreso permitidas. Sirve igual para el registro
 * (DCR) y para la ficha publicada por el programa (CIMD).
 */
export function sanitizeOauthClient(input: unknown): OauthClientMetadata {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<
    string,
    unknown
  >;
  const redirect_uris = [
    ...new Set(
      (Array.isArray(raw.redirect_uris) ? raw.redirect_uris : []).filter(
        isAllowedRedirect,
      ),
    ),
  ].slice(0, MAX_REDIRECTS);
  const client_name = cleanClientName(raw.client_name);
  return {
    ...(client_name ? { client_name } : {}),
    redirect_uris,
    // `native` deja variar el puerto, y solo en este mismo computador.
    application_type: redirect_uris.some((uri) =>
      LOOPBACK.has(new URL(uri).hostname),
    )
      ? 'native'
      : 'web',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

export interface OauthClientView {
  /** Cómo dice llamarse, o el sitio al que vuelve si no lo dice. */
  name: string;
  /** Sitio al que la persona vuelve con el permiso. */
  returns_to: string;
  /** Vuelve a este mismo computador. */
  local: boolean;
  /** La dirección de regreso es de un programa que Vendix reconoce. */
  known: boolean;
}

export function describeOauthClient(
  client_name: string | undefined,
  redirect_uri: string,
): OauthClientView {
  const { hostname, host } = new URL(redirect_uri);
  const local = LOOPBACK.has(hostname);
  const owner = KNOWN_HOSTS[hostname];
  return {
    // Quien vuelve a un sitio conocido se llama como ese sitio.
    name: owner ?? cleanClientName(client_name) ?? host,
    returns_to: host,
    local,
    known: owner !== undefined,
  };
}

/** Deja en la solicitud solo lo que Vendix decide: el alcance se elige en pantalla. */
export function forceScope(req: Request, scope: string): void {
  const url = new URL(req.url, 'http://localhost');
  url.searchParams.set('scope', scope);
  req.url = `${url.pathname}${url.search}`;
}
